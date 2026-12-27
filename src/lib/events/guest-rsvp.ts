import "server-only";

import { getFirestore } from "firebase-admin/firestore";
import { getFirebaseAdminApp } from "@/lib/firebase/admin";
import { runFirestoreWriteTransaction } from "@/lib/firebase/firestore-transaction";
import { promoteWaitlistedGuests, readEventAttendance } from "./event-attendance";
import { EndingAttendance, eventAccountKey, isActiveEventGuest, type EventParticipant } from "./event-participant";
import { isEventId, type EventRecord } from "./event-record";
import { queueRsvpConfirmations } from "./rsvp-confirmation-queue";
import { queueWaitlistApprovalTexts } from "./waitlist-approval-text-queue";

type RsvpOutcome = Exclude<EventParticipant["rsvpStatus"], "none">;

/**
 * Every RSVP and cancellation reads the event's attendance and writes the event or its guests, so simultaneous ones
 * abort and retry each other. Two more attempts than the SDK's default of 5 let a burst on one event settle. Between
 * attempts the SDK waits 1 s, then 1.5 times longer each time, give or take half: about 21 s in all for 7 attempts,
 * at most 31 s, plus the attempts themselves. That stays well inside the 5-minute limit Railway allows a request
 * that sends no data, and neither the RSVP form nor the tests set a shorter timeout.
 */
const rsvpTransactionAttempts = 7;

export class GuestRsvp {
  constructor(private readonly db = getFirestore(getFirebaseAdminApp())) {}

  async submit(eventId: string, uid: string): Promise<RsvpOutcome | null> {
    if (!isEventId(eventId)) return null;

    const eventRef = this.db.collection("events").doc(eventId);
    const participants = eventRef.collection("participants");
    const guestRef = participants.doc(eventAccountKey(uid));

    return runFirestoreWriteTransaction(this.db, async (transaction) => {
      const [eventSnapshot, guestSnapshot] = await transaction.getAll(eventRef, guestRef);
      const event = eventSnapshot.data() as EventRecord | undefined;
      const guest = guestSnapshot.data() as EventParticipant | undefined;
      if (!event || event.ownerUid === uid || !isActiveEventGuest(guest)) return null;
      if (guest.rsvpStatus !== "none") return guest.rsvpStatus;

      const { confirmed, waitlisted } = await readEventAttendance(transaction, participants);
      const sequence = waitlisted.reduce(
        (latest, { participant }) => Math.max(latest, participant.waitlistPosition ?? 0),
        event.rsvpSequence ?? 0,
      );
      const openSpots = (event.capacity ?? Infinity) - confirmed.length;
      const promoted = promoteWaitlistedGuests(transaction, waitlisted, openSpots);
      const rsvpStatus = openSpots > promoted.length ? "confirmed" : "waitlisted";
      // Every new RSVP writes the same event document, so competing submissions retry against fresh attendance.
      const rsvpSequence = sequence + 1;
      transaction.update(eventRef, { rsvpSequence });
      transaction.update(guestRef, {
        rsvpStatus,
        waitlistPosition: rsvpStatus === "waitlisted" ? rsvpSequence : null,
      });
      queueRsvpConfirmations(transaction, eventRef, rsvpStatus === "confirmed"
        ? [...promoted, { ref: guestRef, participant: guest }]
        : promoted);
      queueWaitlistApprovalTexts(transaction, eventRef, promoted);
      return rsvpStatus;
    }, { maxAttempts: rsvpTransactionAttempts });
  }

  async cancel(eventId: string, uid: string): Promise<boolean> {
    if (!isEventId(eventId)) return false;

    const eventRef = this.db.collection("events").doc(eventId);
    const participants = eventRef.collection("participants");
    const guestRef = participants.doc(eventAccountKey(uid));

    return runFirestoreWriteTransaction(this.db, async (transaction) => {
      const [eventSnapshot, guestSnapshot] = await transaction.getAll(eventRef, guestRef);
      const event = eventSnapshot.data() as EventRecord | undefined;
      const guest = guestSnapshot.data() as EventParticipant | undefined;
      if (!event || event.ownerUid === uid || !guest || guest.blockedAt) return false;
      if (guest.membershipStatus === "canceled") return true;
      if (guest.membershipStatus !== "active" || guest.rsvpStatus === "none") return false;

      const ending = await EndingAttendance.read(transaction, guestRef);
      if (guest.rsvpStatus === "confirmed") {
        const { confirmed, waitlisted } = await readEventAttendance(transaction, participants);
        const openSpots = (event.capacity ?? Infinity) - (confirmed.length - 1);
        const promoted = promoteWaitlistedGuests(transaction, waitlisted, Math.min(1, openSpots));
        queueRsvpConfirmations(transaction, eventRef, promoted);
        queueWaitlistApprovalTexts(transaction, eventRef, promoted);
      }

      ending.cancel(transaction);
      return true;
    }, { maxAttempts: rsvpTransactionAttempts });
  }
}

import "server-only";

import { getAuth, type UserRecord } from "firebase-admin/auth";
import { FieldValue, getFirestore, Timestamp, type DocumentReference } from "firebase-admin/firestore";
import { getFirebaseAdminApp } from "@/lib/firebase/admin";
import { runFirestoreWriteTransaction } from "@/lib/firebase/firestore-transaction";
import { checkAttempt, type AttemptWindow } from "./attempt-window";
import { promoteWaitlistedGuests, readEventAttendance } from "./event-attendance";
import { EndingAttendance, eventAccountKey, isActiveEventGuest, type EventParticipant } from "./event-participant";
import { isEventId, type EventRecord } from "./event-record";
import type { GuestSignIn } from "./host-guest-input";
import { queueRsvpConfirmations } from "./rsvp-confirmation-queue";
import { queueWaitlistApprovalTexts } from "./waitlist-approval-text-queue";

/**
 * Account lookups one host can make in each window, across all their events. That covers adding a guest
 * every ten seconds, while keeping the form too slow for testing lists of addresses or phone numbers.
 */
const guestLookupLimit = 60;
const guestLookupWindowMs = 10 * 60 * 1_000;

export class HostEventGuests {
  constructor(
    private readonly db = getFirestore(getFirebaseAdminApp()),
    private readonly auth = getAuth(getFirebaseAdminApp()),
  ) {}

  private async findVerifiedGuest({ kind, value }: GuestSignIn): Promise<UserRecord | null> {
    try {
      const user = kind === "email"
        ? await this.auth.getUserByEmail(value)
        : await this.auth.getUserByPhoneNumber(value);

      if (user.disabled) return null;
      const verifiedSignIn = kind === "email"
        ? user.emailVerified && user.email?.toLowerCase() === value && user.providerData.some(
          (provider) => provider.providerId === "google.com" && provider.email?.toLowerCase() === value,
        )
        : user.phoneNumber === value && user.providerData.some(
          (provider) => provider.providerId === "phone" && provider.phoneNumber === value,
        );
      return verifiedSignIn ? user : null;
    } catch (error) {
      if (error instanceof Error && "code" in error && error.code === "auth/user-not-found") return null;
      throw error;
    }
  }

  /** Checks event ownership and counts one lookup against the host's limit before Taal looks up an account. */
  private authorizeLookup(eventRef: DocumentReference, ownerUid: string) {
    const attemptRef = this.db.collection("guestLookupAttempts").doc(eventAccountKey(ownerUid));
    return runFirestoreWriteTransaction(this.db, async (transaction) => {
      const [eventSnapshot, attemptSnapshot] = await transaction.getAll(eventRef, attemptRef);
      if ((eventSnapshot.data() as EventRecord | undefined)?.ownerUid !== ownerUid) return "event_unavailable";

      const attempt = checkAttempt(attemptSnapshot.data() as AttemptWindow | undefined, Date.now(),
        { limit: guestLookupLimit, windowMs: guestLookupWindowMs });
      if (attempt.status === "rate_limited") return attempt;
      transaction.set(attemptRef, attempt.next);
      return "allowed";
    });
  }

  async confirm(eventId: string, ownerUid: string, signIn: GuestSignIn) {
    if (!isEventId(eventId)) return "event_unavailable";
    const eventRef = this.db.collection("events").doc(eventId);
    const access = await this.authorizeLookup(eventRef, ownerUid);
    if (access !== "allowed") return access;

    const user = await this.findVerifiedGuest(signIn);
    if (!user || user.uid === ownerUid) return "guest_unavailable";

    const participants = eventRef.collection("participants");
    const guestRef = participants.doc(eventAccountKey(user.uid));
    return runFirestoreWriteTransaction(this.db, async (transaction) => {
      const [eventSnapshot, guestSnapshot] = await transaction.getAll(eventRef, guestRef);
      const event = eventSnapshot.data() as EventRecord | undefined;
      const guest = guestSnapshot.data() as EventParticipant | undefined;
      if (event?.ownerUid !== ownerUid) return "event_unavailable";
      if (guest?.blockedAt) return "guest_unavailable";

      const active = isActiveEventGuest(guest);
      if (active && guest.rsvpStatus === "confirmed") return "confirmed";

      const { confirmed, waitlisted } = await readEventAttendance(transaction, participants);
      const openSpots = (event.capacity ?? Infinity) - confirmed.length;
      const queueIndex = active && guest.rsvpStatus === "waitlisted"
        ? waitlisted.findIndex(({ ref }) => ref.id === guestRef.id)
        : waitlisted.length;
      if (openSpots <= queueIndex) return "capacity_reached";

      // Promotion fills open spots in queue order, which includes a waitlisted target. Each promoted guest
      // gets an email and, if they signed in by SMS, an approval text. Adding a guest who was not waitlisted
      // is a direct confirmation and gets only the email.
      const promoted = promoteWaitlistedGuests(transaction, waitlisted, openSpots);
      const confirmations = [...promoted];
      if (queueIndex === waitlisted.length) {
        const participant: EventParticipant = {
          uid: user.uid,
          membershipStatus: "active",
          blockedAt: null,
          rsvpStatus: "confirmed",
          waitlistPosition: null,
          joinedAt: active ? guest.joinedAt : Timestamp.now(),
        };
        // Confirming an account whose earlier membership ended starts a new one with standard access.
        const membership = active ? participant : { ...participant, grants: FieldValue.delete() };
        transaction.set(guestRef, membership, { merge: true });
        confirmations.push({ ref: guestRef, participant });
      }
      queueRsvpConfirmations(transaction, eventRef, confirmations);
      queueWaitlistApprovalTexts(transaction, eventRef, promoted);
      // Manual confirmations contend on the same event document as guest RSVPs and capacity changes.
      transaction.update(eventRef, { rsvpSequence: (event.rsvpSequence ?? 0) + 1 });
      return "confirmed";
    });
  }

  async remove(eventId: string, ownerUid: string, participantId: string) {
    if (!isEventId(eventId)) return "event_unavailable";
    const eventRef = this.db.collection("events").doc(eventId);
    const participants = eventRef.collection("participants");
    const guestRef = participants.doc(participantId);

    return runFirestoreWriteTransaction(this.db, async (transaction) => {
      const [eventSnapshot, guestSnapshot] = await transaction.getAll(eventRef, guestRef);
      const event = eventSnapshot.data() as EventRecord | undefined;
      const guest = guestSnapshot.data() as EventParticipant | undefined;
      if (event?.ownerUid !== ownerUid) return "event_unavailable";
      if (!guest || guest.uid === ownerUid) return "guest_unavailable";
      if (guest.membershipStatus === "removed" && guest.blockedAt) {
        return { removed: false, promotedCount: 0 };
      }
      if (!isActiveEventGuest(guest)) return "guest_unavailable";

      const ending = await EndingAttendance.read(transaction, guestRef);
      let promotedCount = 0;
      if (guest.rsvpStatus === "confirmed") {
        const { confirmed, waitlisted } = await readEventAttendance(transaction, participants);
        const openSpots = (event.capacity ?? Infinity) - (confirmed.length - 1);
        const promoted = promoteWaitlistedGuests(transaction, waitlisted, Math.min(1, openSpots));
        queueRsvpConfirmations(transaction, eventRef, promoted);
        queueWaitlistApprovalTexts(transaction, eventRef, promoted);
        promotedCount = promoted.length;
      }

      ending.block(transaction, Timestamp.now());
      return { removed: true, promotedCount };
    });
  }
}

import "server-only";

import { getFirestore, Timestamp } from "firebase-admin/firestore";
import { getFirebaseAdminApp } from "@/lib/firebase/admin";
import { runFirestoreWriteTransaction } from "@/lib/firebase/firestore-transaction";
import { diffEventGrants, isConfirmedEventGuest, storedEventGrants, type EventGrant } from "./event-grants";
import type { EventParticipant } from "./event-participant";
import { isEventId, type EventRecord } from "./event-record";

export type GuestPermissions = { participantId: string; grants: EventGrant[] };

type PermissionsResult = GuestPermissions | "event_unavailable" | "guest_unavailable";

export function isParticipantId(value: string): boolean {
  return /^[a-f0-9]{64}$/.test(value);
}

// Owner-only management of the grants held by an event's confirmed guests.
export class HostGuestPermissions {
  constructor(private readonly db = getFirestore(getFirebaseAdminApp())) {}

  private refs(eventId: string, participantId: string) {
    const eventRef = this.db.collection("events").doc(eventId);
    return { eventRef, guestRef: eventRef.collection("participants").doc(participantId) };
  }

  async read(eventId: string, ownerUid: string, participantId: string): Promise<PermissionsResult> {
    if (!isEventId(eventId)) return "event_unavailable";
    if (!isParticipantId(participantId)) return "guest_unavailable";

    const { eventRef, guestRef } = this.refs(eventId, participantId);
    return this.db.runTransaction(async (transaction) => {
      const [eventSnapshot, guestSnapshot] = await transaction.getAll(eventRef, guestRef);
      if ((eventSnapshot.data() as EventRecord | undefined)?.ownerUid !== ownerUid) return "event_unavailable";

      const guest = guestSnapshot.data() as EventParticipant | undefined;
      if (!isConfirmedEventGuest(guest)) return "guest_unavailable";
      return { participantId, grants: storedEventGrants(guest?.grants) };
    }, { readOnly: true });
  }

  // Replaces the guest's grants with the owner's selection. The guest must still hold a confirmed RSVP when the
  // transaction commits, so a selection made before the guest canceled or was removed is rejected.
  async update(eventId: string, ownerUid: string, participantId: string, grants: EventGrant[]): Promise<PermissionsResult> {
    if (!isEventId(eventId)) return "event_unavailable";
    if (!isParticipantId(participantId)) return "guest_unavailable";

    const { eventRef, guestRef } = this.refs(eventId, participantId);
    return runFirestoreWriteTransaction(this.db, async (transaction) => {
      const [eventSnapshot, guestSnapshot] = await transaction.getAll(eventRef, guestRef);
      if ((eventSnapshot.data() as EventRecord | undefined)?.ownerUid !== ownerUid) return "event_unavailable";

      const guest = guestSnapshot.data() as EventParticipant | undefined;
      if (!isConfirmedEventGuest(guest)) return "guest_unavailable";

      const { added, removed } = diffEventGrants(storedEventGrants(guest?.grants), grants);
      if (added.length || removed.length) {
        transaction.update(guestRef, { grants });
        transaction.create(eventRef.collection("auditEntries").doc(), {
          action: "guest_permissions_changed",
          actorUid: ownerUid,
          participantId,
          added,
          removed,
          createdAt: Timestamp.now(),
        });
      }
      return { participantId, grants };
    });
  }
}

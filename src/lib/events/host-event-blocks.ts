import "server-only";

import { getAuth, type Auth } from "firebase-admin/auth";
import { getFirestore, type Firestore } from "firebase-admin/firestore";
import { getFirebaseAdminApp } from "@/lib/firebase/admin";
import { runFirestoreWriteTransaction } from "@/lib/firebase/firestore-transaction";
import type { EventParticipant } from "./event-participant";
import { isEventId, type EventRecord } from "./event-record";

/** A blocked account as the event owner sees it. */
export type BlockedEventGuest = {
  participantId: string;
  /** The account's verified sign-in email or phone number, or a short placeholder. */
  label: string;
  blockedAt: string;
};

export type HostEventBlocksView = { name: string; blockedGuests: BlockedEventGuest[] };

export type ClearBlockResult = "cleared" | "event_unavailable" | "block_unavailable" | "block_changed";

const participantIdPattern = /^[0-9a-f]{64}$/;

/**
 * Lists and clears an event's blocks for its owner. Host removal blocks an account by setting the
 * participant's `blockedAt` and `membershipStatus: "removed"`. Clearing only removes `blockedAt`:
 * the membership stays removed with no RSVP, so the account must redeem a live invite and RSVP again.
 */
export class HostEventBlocks {
  private readonly db;
  private readonly auth;

  constructor(db: Firestore = getFirestore(getFirebaseAdminApp()), auth: Auth = getAuth(getFirebaseAdminApp())) {
    this.db = db;
    this.auth = auth;
  }

  async list(eventId: string, uid: string): Promise<HostEventBlocksView | null> {
    if (!isEventId(eventId)) return null;

    const eventRef = this.db.collection("events").doc(eventId);
    const snapshot = await this.db.runTransaction(async (transaction) => {
      const event = (await transaction.get(eventRef)).data() as EventRecord | undefined;
      if (event?.ownerUid !== uid) return null;

      const blocked = await transaction.get(eventRef.collection("participants").where("blockedAt", "!=", null));
      return {
        name: event.name,
        blocked: blocked.docs.flatMap((doc) => {
          const participant = doc.data() as EventParticipant;
          return participant.blockedAt ? [{ participantId: doc.id, participant, blockedAt: participant.blockedAt }] : [];
        }),
      };
    }, { readOnly: true });
    if (!snapshot) return null;

    const lookups = [];
    // Firebase Auth accepts up to 100 account identifiers per lookup.
    for (let index = 0; index < snapshot.blocked.length; index += 100) {
      const accounts = snapshot.blocked.slice(index, index + 100).map(({ participant }) => ({ uid: participant.uid }));
      lookups.push(this.auth.getUsers(accounts));
    }
    const users = (await Promise.all(lookups)).flatMap(({ users }) => users);
    const contacts = new Map(users.map((user) => [user.uid, user.emailVerified ? user.email : user.phoneNumber]));
    const blockedGuests = snapshot.blocked.map(({ participantId, participant, blockedAt }) => ({
      participantId,
      label: contacts.get(participant.uid) || `Guest ${participantId.slice(0, 8)}`,
      blockedAt: blockedAt.toDate().toISOString(),
    }));
    // Most recent blocks first.
    blockedGuests.sort((first, second) => second.blockedAt.localeCompare(first.blockedAt));
    return { name: snapshot.name, blockedGuests };
  }

  /**
   * Clears one account's block. `blockedAt` is the block time the owner saw in the list. If the account
   * was removed again since then, the block has a different time and the clear is refused, so a stale
   * list cannot undo a newer block. Repeating a clear succeeds while the membership stays removed, so a
   * retried request from the owner is safe. Other participants are untouched.
   */
  async clear(eventId: string, uid: string, participantId: string, blockedAt: string): Promise<ClearBlockResult> {
    if (!isEventId(eventId)) return "event_unavailable";

    const eventRef = this.db.collection("events").doc(eventId);
    return runFirestoreWriteTransaction(this.db, async (transaction): Promise<ClearBlockResult> => {
      const event = (await transaction.get(eventRef)).data() as EventRecord | undefined;
      if (event?.ownerUid !== uid) return "event_unavailable";
      if (!participantIdPattern.test(participantId)) return "block_unavailable";

      const participantRef = eventRef.collection("participants").doc(participantId);
      const participant = (await transaction.get(participantRef)).data() as EventParticipant | undefined;
      if (participant?.blockedAt) {
        if (participant.blockedAt.toDate().toISOString() !== blockedAt) return "block_changed";
        // Only the block is cleared. Membership stays removed, with no RSVP or waitlist position.
        transaction.update(participantRef, { blockedAt: null });
        return "cleared";
      }
      return participant?.membershipStatus === "removed" ? "cleared" : "block_unavailable";
    });
  }
}

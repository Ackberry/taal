import "server-only";

import { createHash } from "node:crypto";
import { FieldValue, type DocumentReference, type Timestamp, type Transaction } from "firebase-admin/firestore";
import type { EventGrant } from "./event-grants";

export type EventParticipant = {
  uid: string;
  membershipStatus: "active" | "canceled" | "removed";
  blockedAt: Timestamp | null;
  rsvpStatus: "none" | "waitlisted" | "confirmed";
  waitlistPosition: number | null;
  joinedAt: Timestamp;
  grants?: EventGrant[];
};

export function eventAccountKey(uid: string): string {
  return createHash("sha256").update(uid).digest("hex");
}

export function isActiveEventGuest(guest: EventParticipant | undefined): guest is EventParticipant {
  return guest?.membershipStatus === "active" && !guest.blockedAt;
}

/**
 * Ends guests' attendance. Every cancellation and removal goes through here, so a guest's RSVP, delegated
 * grants, and song requests always end with the membership. Firestore transactions read before they write,
 * and an instance only comes from `read`, so no caller can end a membership without finding its requests.
 */
export class EndingAttendance {
  private readonly guestRef: DocumentReference;
  private readonly requestRefs: DocumentReference[];

  private constructor(guestRef: DocumentReference, requestRefs: DocumentReference[]) {
    this.guestRef = guestRef;
    this.requestRefs = requestRefs;
  }

  /** Finds the guest's song requests. Call it before the transaction's first write. */
  static async read(transaction: Transaction, guestRef: DocumentReference): Promise<EndingAttendance> {
    const requests = guestRef.parent.parent!.collection("songRequests").where("participantId", "==", guestRef.id);
    const snapshot = await transaction.get(requests.select());
    return new EndingAttendance(guestRef, snapshot.docs.map(({ ref }) => ref));
  }

  cancel(transaction: Transaction) {
    this.end(transaction, { membershipStatus: "canceled" });
  }

  /** Removes the guest and blocks their account from the event. */
  block(transaction: Transaction, blockedAt: Timestamp) {
    this.end(transaction, { membershipStatus: "removed", blockedAt });
  }

  private end(
    transaction: Transaction,
    ending: { membershipStatus: "canceled" } | { membershipStatus: "removed"; blockedAt: Timestamp },
  ) {
    transaction.update(this.guestRef, {
      ...ending, rsvpStatus: "none", waitlistPosition: null, grants: FieldValue.delete(),
    });
    for (const ref of this.requestRefs) transaction.delete(ref);
  }
}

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

// Every way a guest's attendance ends goes through this write, so the RSVP and delegated grants always end with
// the membership.
function endEventMembership(
  transaction: Transaction,
  ref: DocumentReference,
  ending: { membershipStatus: "canceled" } | { membershipStatus: "removed"; blockedAt: Timestamp },
) {
  transaction.update(ref, { ...ending, rsvpStatus: "none", waitlistPosition: null, grants: FieldValue.delete() });
}

export function cancelEventGuest(transaction: Transaction, ref: DocumentReference) {
  endEventMembership(transaction, ref, { membershipStatus: "canceled" });
}

export function blockEventGuest(transaction: Transaction, ref: DocumentReference, blockedAt: Timestamp) {
  endEventMembership(transaction, ref, { membershipStatus: "removed", blockedAt });
}

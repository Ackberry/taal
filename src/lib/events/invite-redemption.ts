import "server-only";

import { FieldValue, getFirestore, Timestamp } from "firebase-admin/firestore";
import { getFirebaseAdminApp } from "@/lib/firebase/admin";
import { checkAttempt, type AttemptWindow } from "./attempt-window";
import { eventAccountKey, type EventParticipant } from "./event-participant";
import { openEventFromSnapshot } from "./event-record";
import { parseGuestInviteSegment } from "./invite-input";
import { isLiveInvite, type InviteRecord } from "./invite-record";

const attemptLimit = 10;
const windowDurationMs = 10 * 60 * 1_000;

type RedemptionResult =
  | { status: "redeemed"; eventId: string }
  | { status: "unavailable" }
  | { status: "rate_limited"; retryAfter: number };

export class InviteRedemption {
  constructor(private readonly db = getFirestore(getFirebaseAdminApp())) {}

  async isAvailable(segment: string): Promise<boolean> {
    const link = parseGuestInviteSegment(segment);
    if (!link) return false;

    const snapshot = await this.db.collection("eventInvites").doc(link.token).get();
    const invite = snapshot.data() as InviteRecord | undefined;
    if (!invite || invite.slug !== link.slug || !isLiveInvite(invite, Timestamp.now())) return false;

    return Boolean(openEventFromSnapshot(await this.db.collection("events").doc(invite.eventId).get()));
  }

  async redeem(segment: string, uid: string): Promise<RedemptionResult> {
    const link = parseGuestInviteSegment(segment);
    if (!link) return { status: "unavailable" };

    return this.db.runTransaction(async (transaction) => {
      const inviteRef = this.db.collection("eventInvites").doc(link.token);
      const invite = (await transaction.get(inviteRef)).data() as InviteRecord | undefined;
      if (!invite || invite.slug !== link.slug) return { status: "unavailable" };

      const event = this.db.collection("events").doc(invite.eventId);
      const accountKey = eventAccountKey(uid);
      const participantRef = event.collection("participants").doc(accountKey);
      const attemptRef = event.collection("inviteRedemptionAttempts").doc(accountKey);
      const [eventSnapshot, participantSnapshot, attemptSnapshot] = await transaction.getAll(
        event, participantRef, attemptRef,
      );
      if (!openEventFromSnapshot(eventSnapshot)) return { status: "unavailable" };

      const now = Timestamp.now();
      const attempt = checkAttempt(attemptSnapshot.data() as AttemptWindow | undefined, now.toMillis(),
        { limit: attemptLimit, windowMs: windowDurationMs });
      if (attempt.status === "rate_limited") return attempt;
      transaction.set(attemptRef, attempt.next);

      const participant = participantSnapshot.data() as EventParticipant | undefined;
      if (!isLiveInvite(invite, now) || participant?.blockedAt) {
        return { status: "unavailable" };
      }

      if (participant?.membershipStatus !== "active") {
        const membership: EventParticipant = {
          uid,
          membershipStatus: "active",
          blockedAt: null,
          rsvpStatus: "none",
          waitlistPosition: null,
          joinedAt: now,
        };
        // A returning guest starts with standard access, so grants from an earlier membership are cleared.
        transaction.set(participantRef, { ...membership, grants: FieldValue.delete() }, { merge: true });
      }

      return { status: "redeemed", eventId: invite.eventId };
    });
  }
}

import "server-only";

import { FieldValue, type DocumentReference, type Transaction } from "firebase-admin/firestore";
import { isActiveEventGuest, type EventParticipant } from "./event-participant";

export type WaitlistPromotion = { ref: DocumentReference; participant: EventParticipant };

/**
 * Records one approval text per guest promoted from the waitlist in this transaction.
 * Pass only guests returned by `promoteWaitlistedGuests`: direct confirmations and manual additions
 * of guests who were not waitlisted get a confirmation email but no text.
 *
 * The record carries no phone number. The SMS worker texts only accounts that signed in with a
 * verified U.S. phone number, resolved through Firebase Auth when it sends, and skips the rest,
 * such as Google-only accounts. It also re-checks the confirmation before sending.
 *
 * Deliveries use generated IDs, so a record never collides with one from an earlier promotion.
 * Writes from failed or retried transaction attempts are discarded, so each committed promotion
 * records exactly one delivery, and worker retries act on that same record.
 */
export function queueWaitlistApprovalTexts(
  transaction: Transaction,
  event: DocumentReference,
  promotions: WaitlistPromotion[],
) {
  const deliveries = event.firestore.collection("smsDeliveries");
  for (const { ref, participant } of promotions) {
    if (!isActiveEventGuest(participant) || typeof participant.uid !== "string") continue;
    transaction.create(deliveries.doc(), {
      kind: "waitlist-approval",
      eventId: event.id,
      recipient: { participantId: ref.id, uid: participant.uid, joinedAt: participant.joinedAt ?? null },
      state: "queued",
      createdAt: FieldValue.serverTimestamp(),
    });
  }
}

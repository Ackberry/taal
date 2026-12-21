import "server-only";

import { FieldValue, type DocumentReference, type Transaction } from "firebase-admin/firestore";
import { isActiveEventGuest, type EventParticipant } from "./event-participant";

export type RsvpConfirmation = { ref: DocumentReference; participant: EventParticipant };

const batchSize = 100;

/**
 * Records confirmation emails for guests whose RSVP becomes confirmed in this transaction.
 * Call after all transaction reads. The email worker resolves each recipient's contact address,
 * skips guests without one, and re-checks the confirmation before sending.
 *
 * Batches use generated IDs, so a record cannot collide with an earlier one and fail the action.
 * The transaction itself prevents duplicates: writes from failed or retried attempts are discarded,
 * and a guest who is already confirmed returns before any write. Delivery IDs derive from the batch
 * and participant, so worker task retries stay idempotent.
 */
export function queueRsvpConfirmations(
  transaction: Transaction,
  event: DocumentReference,
  confirmations: RsvpConfirmation[],
) {
  const eligible = confirmations.filter(({ participant }) => (
    isActiveEventGuest(participant) && typeof participant.uid === "string"
  ));
  const batches = event.firestore.collection("eventEmailBatches");
  for (let index = 0; index < eligible.length; index += batchSize) {
    const chunk = eligible.slice(index, index + batchSize);
    transaction.create(batches.doc(), {
      kind: "rsvp-confirmation",
      eventId: event.id,
      recipients: chunk.map(({ ref, participant }) => ({
        participantId: ref.id,
        uid: participant.uid,
        joinedAt: participant.joinedAt ?? null,
      })),
      state: "pending",
      createdAt: FieldValue.serverTimestamp(),
    });
  }
}

import "server-only";

import { FieldValue, type DocumentReference, type Transaction } from "firebase-admin/firestore";
import { isActiveEventGuest, type EventParticipant } from "./event-participant";

export type RsvpConfirmation = { ref: DocumentReference; participant: EventParticipant };

const batchSize = 100;

// A participant can be confirmed at most once per membership: cancellation, removal, and rejoining
// all start a new membership with a fresh `joinedAt`. Keying a batch by its first confirmation makes
// the record unique to that transition, so a duplicate write fails the transaction instead of sending twice.
// Participant IDs derive from the account alone, so the key also names the event.
function confirmationKey(event: DocumentReference, { ref, participant }: RsvpConfirmation) {
  const joinedAt = participant.joinedAt?.toMillis();
  return typeof joinedAt === "number" ? `rsvp-${event.id}-${ref.id}-${joinedAt}` : null;
}

/**
 * Records confirmation emails for guests whose RSVP becomes confirmed in this transaction.
 * Call after all transaction reads. The email worker resolves each recipient's contact address,
 * skips guests without one, and re-checks the confirmation before sending.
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
    const key = confirmationKey(event, chunk[0]);
    transaction.create(key ? batches.doc(key) : batches.doc(), {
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

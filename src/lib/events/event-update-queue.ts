import "server-only";

import { FieldValue, type DocumentReference, type Transaction } from "firebase-admin/firestore";
import { privateDetailFields, type PrivateDetailKey } from "./event-details-input";
import { isActiveEventGuest, type EventParticipant } from "./event-participant";

type UpdatedField = PrivateDetailKey | "name" | "startAt" | "photo" | "referenceImages";

const fieldLabels = {
  name: "Event name",
  startAt: "Date or time",
  photo: "Event photo",
  referenceImages: "Reference images",
};

const batchSize = 100;

export async function queueEventUpdate(
  transaction: Transaction,
  event: DocumentReference,
  changeId: string,
  changedFields: UpdatedField[],
) {
  const snapshot = await transaction.get(event.collection("participants").where("rsvpStatus", "==", "confirmed"));
  const recipients = snapshot.docs.flatMap((doc) => {
    const guest = doc.data() as EventParticipant;
    return isActiveEventGuest(guest) && typeof guest.uid === "string"
      ? [{ participantId: doc.id, uid: guest.uid, joinedAt: guest.joinedAt ?? null }]
      : [];
  });
  const labels = changedFields.map((key) => key in fieldLabels
    ? fieldLabels[key as keyof typeof fieldLabels]
    : privateDetailFields[key as PrivateDetailKey].label);

  const batches = event.firestore.collection("eventEmailBatches");
  for (let index = 0; index < recipients.length; index += batchSize) {
    transaction.create(batches.doc(`${changeId}-${index / batchSize}`), {
      kind: "event-update",
      eventId: event.id,
      labels,
      recipients: recipients.slice(index, index + batchSize),
      state: "pending",
      createdAt: FieldValue.serverTimestamp(),
    });
  }
}

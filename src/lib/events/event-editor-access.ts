import "server-only";

import type { DocumentReference, DocumentSnapshot } from "firebase-admin/firestore";
import { hasEventGrant } from "./event-grants";
import { eventAccountKey, type EventParticipant } from "./event-participant";
import { openEventFromSnapshot, type EventRecord } from "./event-record";

/** A Firestore transaction, or the database itself for a check that a later transaction repeats. */
type DocumentReader = { getAll(...refs: DocumentReference[]): Promise<DocumentSnapshot[]> };

/**
 * An account allowed to change an event's details, schedule, and images: the owner, or a guest holding
 * the edit-details grant with a current confirmed RSVP.
 */
export type EventEditor = { event: EventRecord; role: "owner" | "editor" };

/**
 * The one decision for who may use the event detail, schedule, and image editors. Call it with the
 * transaction that writes the change, so a grant revoked or an RSVP lost before the commit blocks the
 * write, including one sent from an editor that was already open. It grants nothing beyond those
 * editors; owner controls keep checking `ownerUid` themselves.
 */
export async function readEventEditor(reader: DocumentReader, eventRef: DocumentReference, uid: string): Promise<EventEditor | null> {
  const guestRef = eventRef.collection("participants").doc(eventAccountKey(uid));
  const [eventSnapshot, guestSnapshot] = await reader.getAll(eventRef, guestRef);
  const event = openEventFromSnapshot(eventSnapshot);
  if (!event) return null;
  if (event.ownerUid === uid) return { event, role: "owner" };
  return hasEventGrant(guestSnapshot.data() as EventParticipant | undefined, "editDetails") ? { event, role: "editor" } : null;
}

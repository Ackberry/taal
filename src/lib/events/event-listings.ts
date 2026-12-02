import "server-only";

import { getFirestore, type DocumentReference, type Transaction } from "firebase-admin/firestore";
import { getFirebaseAdminApp } from "../firebase/admin.ts";
import { eventImageSummary, eventPhotoDocumentId, type EventImageRecord, type EventImageSummary } from "./event-media-record.ts";
import { eventAccountKey, isActiveEventGuest, type EventParticipant } from "./event-participant.ts";
import type { EventRecord } from "./event-record";

type ListingViewer = { uid: string } | null;

export type EventListing = {
  eventId: string;
  name: string;
  banner?: EventImageSummary;
  hostDisplayName?: string;
};

export function canDiscoverEvent(event: EventRecord, participant: EventParticipant | undefined) {
  return event.listed === true && !participant?.blockedAt;
}

export async function projectEventListing(
  transaction: Transaction,
  eventRef: DocumentReference,
  event: EventRecord,
  participant: EventParticipant | undefined,
): Promise<EventListing | null> {
  if (!canDiscoverEvent(event, participant)) return null;

  const [photoSnapshot, hostSnapshot] = await transaction.getAll(
    eventRef.collection("media").doc(eventPhotoDocumentId),
    eventRef.firestore.collection("hostAccounts").doc(event.ownerUid),
  );
  const listing: EventListing = { eventId: eventRef.id, name: event.name };
  const photo = photoSnapshot.data() as EventImageRecord | undefined;
  if (photo?.kind === "photo") listing.banner = eventImageSummary(photo);
  const displayName: unknown = hostSnapshot.get("displayName");
  if (typeof displayName === "string" && displayName.trim()) listing.hostDisplayName = displayName.trim();
  return listing;
}

// Pass the current verified session, or null for a signed-out viewer.
export async function readEventListings(viewer: ListingViewer, ownerUid?: string): Promise<EventListing[]> {
  return (await readEventListingCards(viewer, ownerUid)).map(({ listing }) => listing);
}

export async function readEventListingCards(
  viewer: ListingViewer,
  ownerUid?: string,
): Promise<{ listing: EventListing; locked: boolean }[]> {
  if (!viewer) return [];

  const db = getFirestore(getFirebaseAdminApp());
  const listed = db.collection("events").where("listed", "==", true);
  const query = ownerUid === undefined ? listed : listed.where("ownerUid", "==", ownerUid);
  const participantKey = eventAccountKey(viewer.uid);

  return db.runTransaction(async (transaction) => {
    const snapshot = await transaction.get(query);
    const cards = await Promise.all(snapshot.docs.map(async (doc) => {
      const event = doc.data() as EventRecord;
      const guestSnapshot = await transaction.get(doc.ref.collection("participants").doc(participantKey));
      const guest = guestSnapshot.data() as EventParticipant | undefined;
      const listing = await projectEventListing(transaction, doc.ref, event, guest);
      if (!listing) return null;
      return { listing, locked: event.ownerUid !== viewer.uid && !isActiveEventGuest(guest) };
    }));
    return cards.filter((card) => card !== null);
  }, { readOnly: true });
}

import "server-only";

import { getFirestore, type DocumentReference, type Query, type Transaction } from "firebase-admin/firestore";
import { getFirebaseAdminApp } from "../firebase/admin.ts";
import { eventImageSummary, eventPhotoDocumentId, type EventImageRecord, type EventImageSummary } from "./event-media-record.ts";
import { eventAccountKey, isActiveEventGuest, type EventParticipant } from "./event-participant.ts";
import { openEventFromSnapshot, type EventRecord } from "./event-record.ts";
import { isHostProfileId, readHostDisplayName } from "./host-profile-record.ts";

type ListingViewer = { uid: string } | null;

export type EventListing = {
  eventId: string;
  name: string;
  banner?: EventImageSummary;
  hostDisplayName?: string;
  hostProfileId?: string;
  featuredArtists?: string[];
};

export type EventListingCard = { listing: EventListing; locked: boolean };

export function canDiscoverEvent(event: EventRecord, participant: EventParticipant | undefined) {
  return !event.closedAt && event.listed === true && !participant?.blockedAt;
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
  if (event.featuredArtists?.length) listing.featuredArtists = event.featuredArtists;
  const photo = photoSnapshot.data() as EventImageRecord | undefined;
  if (photo?.kind === "photo") listing.banner = eventImageSummary(photo);
  const displayName = readHostDisplayName(hostSnapshot.get("displayName"));
  if (displayName !== null) listing.hostDisplayName = displayName;
  const profileId: unknown = hostSnapshot.get("profileId");
  if (isHostProfileId(profileId)) listing.hostProfileId = profileId;
  return listing;
}

// Pass the current verified session, or null for a signed-out viewer.
export async function readEventListings(viewer: ListingViewer, ownerUid?: string): Promise<EventListing[]> {
  return (await readEventListingCards(viewer, ownerUid)).map(({ listing }) => listing);
}

export async function readEventListingCards(
  viewer: ListingViewer,
  ownerUid?: string,
): Promise<EventListingCard[]> {
  if (!viewer) return [];

  const db = getFirestore(getFirebaseAdminApp());
  const listed = db.collection("events").where("listed", "==", true);
  const query = ownerUid === undefined ? listed : listed.where("ownerUid", "==", ownerUid);

  return db.runTransaction(
    (transaction) => projectEventListingCards(transaction, query, viewer.uid),
    { readOnly: true },
  );
}

export async function projectEventListingCards(
  transaction: Transaction,
  query: Query,
  viewerUid: string,
): Promise<EventListingCard[]> {
  const participantKey = eventAccountKey(viewerUid);
  const snapshot = await transaction.get(query);
  const cards = await Promise.all(snapshot.docs.map(async (doc) => {
    const event = openEventFromSnapshot(doc);
    if (!event) return null;
    const guestSnapshot = await transaction.get(doc.ref.collection("participants").doc(participantKey));
    const guest = guestSnapshot.data() as EventParticipant | undefined;
    const listing = await projectEventListing(transaction, doc.ref, event, guest);
    if (!listing) return null;
    return { listing, locked: event.ownerUid !== viewerUid && !isActiveEventGuest(guest) };
  }));
  return cards.filter((card) => card !== null);
}

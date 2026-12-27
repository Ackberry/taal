import "server-only";

import { FieldPath, getFirestore, type DocumentReference, type Query, type QueryDocumentSnapshot, type Transaction } from "firebase-admin/firestore";
import { getFirebaseAdminApp } from "../firebase/admin.ts";
import { decodeDiscoveryCursor, discoveryCursorKey, encodeDiscoveryCursor } from "./discovery-cursor.ts";
import { eventImageSummary, eventPhotoDocumentId, type EventImageRecord, type EventImageSummary } from "./event-media-record.ts";
import { eventAccountKey, isActiveEventGuest, type EventParticipant } from "./event-participant.ts";
import type { EventRecord } from "./event-record";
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

const discoveryPageSize = 24;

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

export async function readDiscoveryPage(viewer: { uid: string; sessionKey: string }, cursor?: string) {
  const db = getFirestore(getFirebaseAdminApp());
  let key = cursor ? await discoveryCursorKey(db, viewer.sessionKey) : null;
  const emptyPage: { cards: EventListingCard[]; nextCursor?: string } = { cards: [] };
  if (cursor && !key) return emptyPage;

  const after = cursor && key ? decodeDiscoveryCursor(cursor, key) : null;
  const listed = db.collection("events").where("listed", "==", true).orderBy(FieldPath.documentId());
  const query = (after ? listed.startAfter(after) : listed).limit(discoveryPageSize + 1);
  const { cards, lastExamined } = await db.runTransaction(async (transaction) => {
    const snapshot = await transaction.get(query);
    const page = snapshot.docs.slice(0, discoveryPageSize);
    return {
      cards: await projectListingDocuments(transaction, page, viewer.uid),
      lastExamined: snapshot.size > discoveryPageSize ? page.at(-1)?.id : undefined,
    };
  }, { readOnly: true });
  if (!lastExamined) return { cards };

  key ??= await discoveryCursorKey(db, viewer.sessionKey);
  return key ? { cards, nextCursor: encodeDiscoveryCursor(lastExamined, key) } : emptyPage;
}

export async function projectEventListingCards(
  transaction: Transaction,
  query: Query,
  viewerUid: string,
): Promise<EventListingCard[]> {
  const snapshot = await transaction.get(query);
  return projectListingDocuments(transaction, snapshot.docs, viewerUid);
}

async function projectListingDocuments(
  transaction: Transaction,
  docs: QueryDocumentSnapshot[],
  viewerUid: string,
): Promise<EventListingCard[]> {
  const participantKey = eventAccountKey(viewerUid);
  const cards = await Promise.all(docs.map(async (doc) => {
    const event = doc.data() as EventRecord;
    const guestSnapshot = await transaction.get(doc.ref.collection("participants").doc(participantKey));
    const guest = guestSnapshot.data() as EventParticipant | undefined;
    const listing = await projectEventListing(transaction, doc.ref, event, guest);
    if (!listing) return null;
    return { listing, locked: event.ownerUid !== viewerUid && !isActiveEventGuest(guest) };
  }));
  return cards.filter((card) => card !== null);
}

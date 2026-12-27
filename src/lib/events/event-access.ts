import "server-only";

import { getFirestore, type DocumentReference, type Transaction } from "firebase-admin/firestore";
import { getFirebaseAdminApp } from "@/lib/firebase/admin";
import { EventImageStorage } from "@/lib/firebase/event-image-storage";
import { canDiscoverEvent, projectEventListing, type EventListing } from "./event-listings";
import { eventImageSummary, eventPhotoDocumentId, isEventImageId, type EventImageRecord, type EventImageSummary } from "./event-media-record";
import { eventAccountKey, isActiveEventGuest, type EventParticipant } from "./event-participant";
import type { PrivateEventDetails } from "./event-details-input";
import { isEventId, openEventFromSnapshot, selectPrivateEventDetails, type EventRecord } from "./event-record";
import { hasEventGrant } from "./event-grants";
import { songRequestAvailability } from "./song-request-availability";

export type EventDetails = { startAt: string | null; referenceImages?: EventImageSummary[] } & PrivateEventDetails;

type MemberEventView = { name: string; photo?: EventImageSummary } & (
  | { role: "host"; details: EventDetails }
  | {
    role: "guest";
    rsvpStatus: "confirmed";
    details: EventDetails;
    songRequestsOpen: boolean;
    /** The scheduled closing time while requests are open. Omitted without an active schedule. */
    songRequestsClosesAt?: string;
    /** Present when the guest holds the edit-details grant. The editors check it again on each write. */
    canEditDetails?: true;
  }
  | { role: "guest"; rsvpStatus: "none" | "waitlisted" }
);

type EventView = MemberEventView | ({ role: "preview" } & EventListing);

function eventDetails(event: EventRecord): EventDetails {
  return { startAt: event.startAt?.toDate().toISOString() ?? null, ...selectPrivateEventDetails(event) };
}

async function readEventContext(transaction: Transaction, eventRef: DocumentReference, uid: string) {
  const participantRef = eventRef.collection("participants").doc(eventAccountKey(uid));
  const [eventSnapshot, participantSnapshot] = await transaction.getAll(eventRef, participantRef);

  return {
    event: openEventFromSnapshot(eventSnapshot),
    guest: participantSnapshot.data() as EventParticipant | undefined,
  };
}

function memberEventView(event: EventRecord, guest: EventParticipant | undefined, uid: string): MemberEventView | null {
  if (event.ownerUid === uid) return { name: event.name, role: "host", details: eventDetails(event) };

  if (!isActiveEventGuest(guest)) return null;

  const base = { name: event.name, role: "guest" } as const;
  switch (guest.rsvpStatus) {
    case "confirmed": {
      const { open, closesAt } = songRequestAvailability(event, Date.now());
      return {
        ...base,
        rsvpStatus: "confirmed",
        details: eventDetails(event),
        songRequestsOpen: open,
        ...(open && closesAt && { songRequestsClosesAt: closesAt }),
        ...(hasEventGrant(guest, "editDetails") && { canEditDetails: true as const }),
      };
    }
    case "none":
    case "waitlisted":
      return { ...base, rsvpStatus: guest.rsvpStatus };
    default:
      return null;
  }
}

export async function readEventView(eventId: string, uid: string): Promise<EventView | null> {
  if (!isEventId(eventId)) return null;

  const db = getFirestore(getFirebaseAdminApp());
  const eventRef = db.collection("events").doc(eventId);
  const media = eventRef.collection("media");
  return db.runTransaction(async (transaction) => {
    const { event: record, guest } = await readEventContext(transaction, eventRef, uid);
    if (!record) return null;
    const event = memberEventView(record, guest, uid);
    if (!event) {
      const listing = await projectEventListing(transaction, eventRef, record, guest);
      return listing && { role: "preview", ...listing };
    }

    if ("details" in event) {
      const images = (await transaction.get(media)).docs.map((doc) => doc.data() as EventImageRecord);
      const photo = images.find((image) => image.kind === "photo");
      if (photo) event.photo = eventImageSummary(photo);

      const references = images.filter((image) => image.kind === "reference");
      references.sort((first, second) => first.createdAt.toMillis() - second.createdAt.toMillis());
      if (references.length) event.details.referenceImages = references.map(eventImageSummary);
    } else {
      const photo = (await transaction.get(media.doc(eventPhotoDocumentId))).data() as EventImageRecord | undefined;
      if (photo) event.photo = eventImageSummary(photo);
    }
    return event;
  }, { readOnly: true });
}

/** The event name and private details for a guest whose RSVP is confirmed right now; otherwise `null`. */
export type ConfirmedGuestEvent = { name: string; details: EventDetails };

/**
 * A fresh read of what a confirmed guest may see, under the same rules as the event page. Hosts,
 * waitlisted guests, former members, and previews get `null`, so a caller never returns private details
 * to an account that lost confirmed access.
 */
export async function readConfirmedGuestEvent(eventId: string, uid: string): Promise<ConfirmedGuestEvent | null> {
  const view = await readEventView(eventId, uid);
  if (view?.role !== "guest" || view.rsvpStatus !== "confirmed") return null;
  return { name: view.name, details: view.details };
}

export async function readEventImage(eventId: string, imageId: string, uid: string): Promise<Buffer | null> {
  if (!isEventId(eventId) || !isEventImageId(imageId)) return null;

  const app = getFirebaseAdminApp();
  const db = getFirestore(app);
  const eventRef = db.collection("events").doc(eventId);
  const media = eventRef.collection("media");
  const record = await db.runTransaction(async (transaction) => {
    const { event, guest } = await readEventContext(transaction, eventRef, uid);
    if (!event) return null;
    const view = memberEventView(event, guest, uid);
    if (!view && !canDiscoverEvent(event, guest)) return null;

    const photo = (await transaction.get(media.doc(eventPhotoDocumentId))).data() as EventImageRecord | undefined;
    if (photo?.kind === "photo" && photo.id === imageId) return photo;
    if (!view || !("details" in view)) return null;

    const reference = (await transaction.get(media.doc(imageId))).data() as EventImageRecord | undefined;
    return reference?.kind === "reference" && reference.id === imageId ? reference : null;
  }, { readOnly: true });
  if (!record) return null;

  try {
    return await new EventImageStorage(app).download(record.objectPath);
  } catch (error) {
    if (error instanceof Error && "code" in error && error.code === 404) return null;
    throw error;
  }
}

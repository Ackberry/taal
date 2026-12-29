import "server-only";

import { createHash } from "node:crypto";
import { FieldValue, getFirestore, Timestamp } from "firebase-admin/firestore";
import { getFirebaseAdminApp } from "@/lib/firebase/admin";
import type { EventListingUpdate } from "./event-listing-input";
import { isEventId, openEventFromSnapshot, type EventRecord } from "./event-record";
import { assertFutureEventStart } from "./event-start";
import type { EventCreationInput, HostEvent } from "./host-event-input";

export class HostEventError extends Error {
  constructor(readonly code: "host_approval_required" | "request_conflict") {
    super(code);
  }
}

function digest(value: unknown) {
  return createHash("sha256").update(JSON.stringify(value)).digest("hex");
}

function toHostEvent(eventId: string, record: EventRecord): HostEvent {
  return {
    eventId,
    name: record.name,
    startAt: record.startAt?.toDate().toISOString() ?? null,
    capacity: record.capacity ?? null,
  };
}

export class HostEvents {
  private readonly hosts;
  private readonly events;

  constructor(private readonly db = getFirestore(getFirebaseAdminApp())) {
    this.hosts = db.collection("hostAccounts");
    this.events = db.collection("events");
  }

  async list(uid: string) {
    return this.db.runTransaction(async (transaction) => {
      if (!(await transaction.get(this.hosts.doc(uid))).exists) {
        throw new HostEventError("host_approval_required");
      }

      const snapshot = await transaction.get(this.events.where("ownerUid", "==", uid));
      return snapshot.docs
        .flatMap((doc) => {
          const event = openEventFromSnapshot(doc);
          if (!event) return [];
          const playlist = event.spotifyPlaylist;
          return [{
            ...toHostEvent(doc.id, event),
            listed: event.listed === true,
            featuredArtists: event.featuredArtists ?? [],
            playlist: playlist ? { id: playlist.id, name: playlist.name } : null,
          }];
        })
        .sort((a, b) => a.name.localeCompare(b.name) || a.eventId.localeCompare(b.eventId));
    }, { readOnly: true });
  }

  async listOwnedDiscoverableEvents(uid: string) {
    const snapshot = await this.events.where("ownerUid", "==", uid).where("listed", "==", true).select("name", "closedAt").get();
    return snapshot.docs
      .filter((doc) => !doc.get("closedAt"))
      .map((doc) => ({ eventId: doc.id, name: (doc.data() as Pick<EventRecord, "name">).name }))
      .sort((a, b) => a.name.localeCompare(b.name) || a.eventId.localeCompare(b.eventId));
  }

  async updateListing(eventId: string, uid: string, update: EventListingUpdate): Promise<EventListingUpdate | null> {
    if (!isEventId(eventId)) return null;

    const ref = this.events.doc(eventId);
    const auditRef = ref.collection("auditEntries").doc();
    const isHiding = "listed" in update && !update.listed;
    return this.db.runTransaction(async (transaction) => {
      const [snapshot, host] = await transaction.getAll(ref, this.hosts.doc(uid));
      const event = openEventFromSnapshot(snapshot);
      if (event?.ownerUid !== uid || (!isHiding && !host.exists)) return null;

      if ("listed" in update) {
        if ((event.listed === true) === update.listed) return update;
        transaction.update(ref, update);
        transaction.create(auditRef, {
          action: "event_listing_visibility_updated",
          actorUid: uid,
          listed: update.listed,
          createdAt: FieldValue.serverTimestamp(),
        });
      } else {
        const current = event.featuredArtists ?? [];
        const names = update.featuredArtists;
        if (current.length === names.length && current.every((name, index) => name === names[index])) return update;
        transaction.update(ref, { featuredArtists: names.length ? names : FieldValue.delete() });
        transaction.create(auditRef, {
          action: "event_featured_artists_updated",
          actorUid: uid,
          featuredArtists: names,
          createdAt: FieldValue.serverTimestamp(),
        });
      }
      return update;
    });
  }

  async create(uid: string, input: EventCreationInput) {
    const eventId = `event-${digest([uid, input.requestId])}`;
    const ref = this.events.doc(eventId);
    const creationFingerprint = digest([input.name, input.startAt, input.capacity]);

    return this.db.runTransaction(async (transaction) => {
      if (!(await transaction.get(this.hosts.doc(uid))).exists) {
        throw new HostEventError("host_approval_required");
      }

      const existing = (await transaction.get(ref)).data() as EventRecord | undefined;
      if (existing) {
        if (existing.closedAt || existing.ownerUid !== uid || existing.creationFingerprint !== creationFingerprint) {
          throw new HostEventError("request_conflict");
        }
        return { event: toHostEvent(eventId, existing), created: false };
      }

      if (input.startAt) assertFutureEventStart(input.startAt);
      const record: EventRecord = {
        ownerUid: uid,
        name: input.name,
        startAt: input.startAt && Timestamp.fromDate(input.startAt),
        capacity: input.capacity,
        creationFingerprint,
      };
      transaction.create(ref, record);
      return { event: toHostEvent(eventId, record), created: true };
    });
  }
}

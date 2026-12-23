import "server-only";

import { getFirestore, type Firestore } from "firebase-admin/firestore";
import { getFirebaseAdminApp } from "../firebase/admin.ts";
import type { SpotifyTrack } from "../spotify/track.ts";
import { isEventId, type EventRecord } from "./event-record.ts";
import { readTracklistParts } from "./event-tracklist.ts";
import { songRequestAvailability, type SongRequestAvailability } from "./song-request-availability.ts";
import type { SongRequestRecord } from "./song-request-record.ts";

/** A song request as the event owner sees it, including the guest's first name or nickname. */
export type HostSongRequest = { id: string; name: string; track: SpotifyTrack; createdAt: string };

/**
 * The owner's list. `truncated` is true when more requests exist past the limit. `availability` says
 * whether guests can submit; requests stay listed while submissions are closed.
 */
export type HostSongRequestList = {
  requests: HostSongRequest[];
  truncated: boolean;
  availability: SongRequestAvailability;
};

export type PendingSongRequestTrack = {
  track: Pick<SpotifyTrack, "id" | "name" | "artists">;
  requestCount: number;
  submissions: Pick<HostSongRequest, "id" | "name" | "createdAt">[];
};

export type HostSongRequestReview =
  | { status: "ready"; eventName: string; tracks: PendingSongRequestTrack[] }
  | { status: "tracklist_sync_required"; eventName: string };

/** The most requests returned by the flat list and the batch size for review reads. */
export const hostSongRequestLimit = 500;

/**
 * Lists an event's song requests for its owner, oldest first. Returns `null` for anyone else.
 * Each `id` is `{participantId}_{trackId}`; the participant key lets later host tools act on one guest's requests.
 */
export class HostSongRequests {
  private readonly db;

  constructor(db: Firestore = getFirestore(getFirebaseAdminApp())) {
    this.db = db;
  }

  async list(eventId: string, uid: string, limit = hostSongRequestLimit): Promise<HostSongRequestList | null> {
    if (!isEventId(eventId)) return null;

    const eventRef = this.db.collection("events").doc(eventId);
    return this.db.runTransaction(async (transaction) => {
      const event = (await transaction.get(eventRef)).data() as EventRecord | undefined;
      if (event?.ownerUid !== uid) return null;

      const snapshot = await transaction.get(
        // Read one extra request to tell the owner whether the list was cut off.
        eventRef.collection("songRequests").orderBy("createdAt").limit(limit + 1),
      );
      const requests = snapshot.docs.slice(0, limit).map((doc) => {
        const { name, track, createdAt } = doc.data() as SongRequestRecord;
        return { id: doc.id, name, track, createdAt: createdAt.toDate().toISOString() };
      });
      return { requests, truncated: snapshot.size > limit, availability: songRequestAvailability(event, Date.now()) };
    }, { readOnly: true });
  }

  /** Reads the owner's review queue from the same snapshot as the synced playlist. */
  async review(eventId: string, uid: string): Promise<HostSongRequestReview | null> {
    if (!isEventId(eventId)) return null;

    const eventRef = this.db.collection("events").doc(eventId);
    return this.db.runTransaction(async (transaction) => {
      const event = (await transaction.get(eventRef)).data() as EventRecord | undefined;
      if (event?.ownerUid !== uid) return null;

      const eventName = event.name;
      if (event.spotifyPlaylist && !event.spotifyTracklist) {
        return { status: "tracklist_sync_required", eventName };
      }
      const tracklist = event.spotifyPlaylist
        ? await readTracklistParts(transaction, eventRef, event.spotifyTracklist)
        : null;
      const linkedIds = new Set(tracklist?.map(({ id }) => id));

      const pending = new Map<string, PendingSongRequestTrack>();
      const query = eventRef.collection("songRequests").orderBy("createdAt").limit(hostSongRequestLimit);
      let page = await transaction.get(query);
      for (;;) {
        for (const doc of page.docs) {
          const { trackId, name, track, createdAt } = doc.data() as SongRequestRecord;
          if (linkedIds.has(trackId)) continue;

          let row = pending.get(trackId);
          if (!row) {
            row = { track: { id: trackId, name: track.name, artists: track.artists }, requestCount: 0, submissions: [] };
            pending.set(trackId, row);
          }
          row.submissions.push({ id: doc.id, name, createdAt: createdAt.toDate().toISOString() });
          // Each stored request represents one verified account for this event and track.
          row.requestCount++;
        }
        const last = page.docs.at(-1);
        if (page.size < hostSongRequestLimit || !last) break;
        // Use the document cursor so equal submission times do not skip requests.
        page = await transaction.get(query.startAfter(last));
      }
      return { status: "ready", eventName, tracks: [...pending.values()] };
    }, { readOnly: true });
  }
}

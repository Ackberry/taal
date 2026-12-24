import "server-only";

import { getFirestore, type Firestore, type QueryDocumentSnapshot, type Timestamp } from "firebase-admin/firestore";
import { getFirebaseAdminApp } from "../firebase/admin.ts";
import { runFirestoreWriteTransaction } from "../firebase/firestore-transaction.ts";
import type { SpotifyPlaylistTrack } from "../spotify/playlists.ts";
import { isSpotifyTrackId, type SpotifyTrack } from "../spotify/track.ts";
import { isEventId, type EventRecord } from "./event-record.ts";
import { readTracklistParts } from "./event-tracklist.ts";
import { songRequestAvailability, type SongRequestAvailability } from "./song-request-availability.ts";
import type { SongRequestRecord } from "./song-request-record.ts";

/** A song request as the event owner sees it, including the guest's first name or nickname. */
export type HostSongRequest = { id: string; name: string; track: SpotifyTrack; createdAt: string; version: string };

/**
 * The owner's list. `truncated` is true when more requests exist past the limit. `availability` says
 * whether guests can submit; requests stay listed while submissions are closed.
 */
export type HostSongRequestList = {
  requests: HostSongRequest[];
  truncated: boolean;
  availability: SongRequestAvailability;
};

export type HostSongSubmission = Omit<HostSongRequest, "track">;

export type HostSongRequestGroup = {
  track: SpotifyPlaylistTrack;
  submissions: HostSongSubmission[];
};

type HostSongRequestReview = {
  pending: HostSongRequestGroup[];
  linked: HostSongRequestGroup[];
  availability: SongRequestAvailability;
};

/** The most individual requests returned by the owner list API. */
export const hostSongRequestLimit = 500;

export type RemoveSongRequestResult = "removed" | "event_unavailable" | "request_changed" | "invalid_input";

function requestVersion(created: Timestamp): string {
  return `${created.seconds}.${String(created.nanoseconds).padStart(9, "0")}`;
}

function toHostSongRequest(doc: QueryDocumentSnapshot): HostSongRequest {
  const { name, track, createdAt } = doc.data() as SongRequestRecord;
  return {
    id: doc.id,
    name,
    track,
    createdAt: createdAt.toDate().toISOString(),
    version: requestVersion(doc.createTime),
  };
}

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
      const requests = snapshot.docs.slice(0, limit).map(toHostSongRequest);
      return { requests, truncated: snapshot.size > limit, availability: songRequestAvailability(event, Date.now()) };
    }, { readOnly: true });
  }

  async review(eventId: string, uid: string): Promise<HostSongRequestReview | null> {
    if (!isEventId(eventId)) return null;

    const eventRef = this.db.collection("events").doc(eventId);
    return this.db.runTransaction(async (transaction) => {
      const event = (await transaction.get(eventRef)).data() as EventRecord | undefined;
      if (event?.ownerUid !== uid) return null;

      const tracks = await readTracklistParts(transaction, eventRef, event.spotifyTracklist);
      // The flat API is capped. Read every submission here so the grouped counts are exact.
      const requests = await transaction.get(eventRef.collection("songRequests").orderBy("createdAt"));
      const linked = new Map<string, HostSongRequestGroup>();
      for (const track of tracks ?? []) {
        if (!linked.has(track.id)) linked.set(track.id, { track, submissions: [] });
      }

      const pending = new Map<string, HostSongRequestGroup>();
      for (const doc of requests.docs) {
        const { track, ...submission } = toHostSongRequest(doc);
        let group = linked.get(track.id) ?? pending.get(track.id);
        if (!group) {
          const { id, name, artists } = track;
          group = { track: { id, name, artists }, submissions: [] };
          pending.set(id, group);
        }
        group.submissions.push(submission);
      }
      return {
        pending: [...pending.values()],
        linked: [...linked.values()],
        availability: songRequestAvailability(event, Date.now()),
      };
    }, { readOnly: true });
  }

  async remove(eventId: string, uid: string, id: string, version: string): Promise<RemoveSongRequestResult> {
    if (!isEventId(eventId)) return "event_unavailable";
    if (!/^[0-9a-f]{64}_$/.test(id.slice(0, 65)) || !isSpotifyTrackId(id.slice(65)) ||
      !/^\d{1,12}\.\d{9}$/.test(version)) return "invalid_input";

    const eventRef = this.db.collection("events").doc(eventId);
    return runFirestoreWriteTransaction(this.db, async (transaction) => {
      const event = (await transaction.get(eventRef)).data() as EventRecord | undefined;
      if (event?.ownerUid !== uid) return "event_unavailable";

      const ref = eventRef.collection("songRequests").doc(id);
      const request = await transaction.get(ref);
      if (!request.createTime) return "removed";
      // A guest can submit the same track again under the same document ID.
      if (requestVersion(request.createTime) !== version) return "request_changed";

      transaction.delete(ref);
      return "removed";
    });
  }
}

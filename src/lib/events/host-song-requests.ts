import "server-only";

import { getFirestore, type Firestore, type QueryDocumentSnapshot, type Timestamp } from "firebase-admin/firestore";
import { getFirebaseAdminApp } from "../firebase/admin.ts";
import { runFirestoreWriteTransaction } from "../firebase/firestore-transaction.ts";
import { isSpotifyTrackId, type SpotifyTrack } from "../spotify/track.ts";
import type { EventParticipant } from "./event-participant.ts";
import { isEventId, type EventRecord } from "./event-record.ts";
import { readTracklistParts } from "./event-tracklist.ts";
import { songRequestAvailability, type SongRequestAvailability } from "./song-request-availability.ts";
import type { SongRequestRecord } from "./song-request-record.ts";
import { groupRequestsBySong, playlistRow, type CountedRequest, type SongRequestGroup } from "./track-request-counts.ts";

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

export type SongRequestReviewTrack = {
  track: Pick<SpotifyTrack, "id" | "name" | "artists">;
  requestCount: number;
  submissions: HostSongSubmission[];
};

export type HostSongRequestReview =
  | { status: "ready"; eventName: string; tracks: SongRequestReviewTrack[]; linked: SongRequestReviewTrack[] }
  | { status: "tracklist_sync_required"; eventName: string };

/** The most requests returned by the flat list and the batch size for review reads. */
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
      const linked = new Map<string, SongRequestReviewTrack>();
      for (const { id, name, artists } of tracklist ?? []) {
        if (!linked.has(id)) linked.set(id, { track: { id, name, artists }, requestCount: 0, submissions: [] });
      }
      const docs = [];
      const query = eventRef.collection("songRequests").orderBy("createdAt").limit(hostSongRequestLimit);
      let page = await transaction.get(query);
      for (;;) {
        docs.push(...page.docs);
        const last = page.docs.at(-1);
        if (page.size < hostSongRequestLimit || !last) break;
        // Use the document cursor so equal submission times do not skip requests.
        page = await transaction.get(query.startAfter(last));
      }

      // Rows follow the request counts: one row per song (track IDs joined by relinking), on the playlist at the
      // earliest of its IDs in playlist order, otherwise pending under its earliest request's track. Each row
      // counts accounts once, and lists every submission so each can be removed.
      const position = new Map<string, number>();
      for (const { id } of tracklist ?? []) if (!position.has(id)) position.set(id, position.size);
      const songOf = new Map<string, SongRequestGroup>();
      for (const song of groupRequestsBySong(docs.map((doc) => doc.data() as CountedRequest))) {
        for (const request of song.requests) songOf.set(request.trackId, song);
      }
      const pending = new Map<SongRequestGroup, SongRequestReviewTrack>();
      const accounts = new Map<SongRequestReviewTrack, Set<string>>();
      for (const doc of docs) {
        const song = songOf.get(doc.get("trackId") as SongRequestRecord["trackId"])!;
        const linkedId = playlistRow(song.trackIds, position)?.trackId;
        let row = linkedId === undefined ? pending.get(song) : linked.get(linkedId);
        if (!row) {
          const [{ trackId: id, track: { name, artists } }] = song.requests;
          row = { track: { id, name, artists }, requestCount: 0, submissions: [] };
          pending.set(song, row);
        }
        const { id, name, createdAt, version } = toHostSongRequest(doc);
        row.submissions.push({ id, name, createdAt, version });
        const counted = accounts.get(row) ?? new Set<string>();
        accounts.set(row, counted);
        counted.add(doc.get("participantId") as SongRequestRecord["participantId"]);
        row.requestCount = counted.size;
      }
      return { status: "ready", eventName, tracks: [...pending.values()], linked: [...linked.values()] };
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

      const requests = eventRef.collection("songRequests");
      const ref = requests.doc(id);
      const request = await transaction.get(ref);
      if (!request.createTime) return "removed";
      // A guest can submit the same track again under the same document ID.
      if (requestVersion(request.createTime) !== version) return "request_changed";

      const guestRef = eventRef.collection("participants").doc(id.slice(0, 64));
      const guest = (await transaction.get(guestRef)).data() as EventParticipant | undefined;
      // A guest without a count gets one here. Otherwise a submission that counted their requests before this
      // removal would store a total that is one too high.
      const count = guest && (guest.songRequestCount ??
        (await transaction.get(requests.where("participantId", "==", guestRef.id).count())).data().count);
      transaction.delete(ref);
      // Frees a place under the guest's limit.
      if (count) transaction.update(guestRef, { songRequestCount: count - 1 });
      return "removed";
    });
  }
}

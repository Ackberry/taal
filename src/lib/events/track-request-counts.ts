import "server-only";

import { getFirestore, type DocumentReference, type Firestore, type Transaction } from "firebase-admin/firestore";
import { getFirebaseAdminApp } from "../firebase/admin.ts";
import type { SpotifyPlaylistTrack } from "../spotify/playlists.ts";
import type { SpotifyTrack } from "../spotify/track.ts";
import { isEventId, type EventRecord } from "./event-record.ts";
import { readTracklistParts } from "./event-tracklist.ts";
import type { SongRequestRecord } from "./song-request-record.ts";

/** One Spotify track's requests at one event, counted once per verified account. */
export type TrackRequestCount = {
  trackId: string;
  /** Display details from the earliest request's Spotify lookup. */
  track: SpotifyTrack;
  requestCount: number;
  firstRequestedAt: string;
};

/** A track on the event's linked playlist and how many accounts requested it. */
export type PlaylistTrackRequestCount = { trackId: string; requestCount: number };

/**
 * An event's request counts, split by the last synced tracklist of the linked playlist. Tracks not on it
 * need the owner's review. Tracks already on it only gain a count: no second review row, no Spotify copy.
 */
export type EventTrackRequestCounts = {
  /** Requested tracks not on the linked playlist, most requested first, then oldest first. */
  review: TrackRequestCount[];
  /** Requested tracks on the linked playlist, in playlist order. */
  onPlaylist: PlaylistTrackRequestCount[];
  /** False when no playlist is linked or its tracklist has not been synced since the link. */
  tracklistSynced: boolean;
  /** Every stored request, so callers can show the total without a separate count. */
  totalRequests: number;
};

/** The request fields counting reads. Names and account IDs are left out. */
type CountedRequest = Pick<SongRequestRecord, "participantId" | "trackId" | "track" | "createdAt">;

/**
 * Groups requests by Spotify track. Request IDs already allow one request per account and track, but
 * counting distinct participant IDs keeps the count right even if a record were duplicated.
 */
export function countTrackRequests(requests: Iterable<CountedRequest>): TrackRequestCount[] {
  const groups = new Map<string, { first: CountedRequest; accounts: Set<string> }>();
  for (const request of requests) {
    const group = groups.get(request.trackId);
    if (!group) {
      groups.set(request.trackId, { first: request, accounts: new Set([request.participantId]) });
      continue;
    }
    group.accounts.add(request.participantId);
    if (request.createdAt.toMillis() < group.first.createdAt.toMillis()) group.first = request;
  }

  return [...groups.values()].map(({ first, accounts }) => ({
    trackId: first.trackId,
    track: first.track,
    requestCount: accounts.size,
    firstRequestedAt: first.createdAt.toDate().toISOString(),
  }));
}

/** Splits counts by the synced tracklist. With no tracklist, every requested track needs review. */
export function splitByTracklist(
  counts: TrackRequestCount[],
  tracklist: SpotifyPlaylistTrack[] | null,
): Pick<EventTrackRequestCounts, "review" | "onPlaylist"> {
  const byTrack = new Map(counts.map((count) => [count.trackId, count]));
  const onPlaylist: PlaylistTrackRequestCount[] = [];
  for (const { id } of tracklist ?? []) {
    const count = byTrack.get(id);
    if (!count) continue;
    onPlaylist.push({ trackId: id, requestCount: count.requestCount });
    byTrack.delete(id);
  }

  const review = [...byTrack.values()].sort((first, second) =>
    second.requestCount - first.requestCount || first.firstRequestedAt.localeCompare(second.firstRequestedAt) ||
    first.trackId.localeCompare(second.trackId));
  return { review, onPlaylist };
}

/**
 * Counts song requests for an event's owner. Counts come from the request documents themselves rather
 * than a stored counter, so they cover requests made before counting existed, stay exact under
 * concurrent retries, follow the playlist after every sync or relink, and drop when a request is deleted.
 * Every request is read: the count is never cut off at the owner list's limit.
 */
export class TrackRequestCounts {
  private readonly db;

  constructor(db: Firestore = getFirestore(getFirebaseAdminApp())) {
    this.db = db;
  }

  /** Returns the counts for the event's owner, or `null` for anyone else or an unknown event. */
  async read(eventId: string, uid: string): Promise<EventTrackRequestCounts | null> {
    if (!isEventId(eventId)) return null;

    const eventRef = this.db.collection("events").doc(eventId);
    return this.db.runTransaction(async (transaction) => {
      const event = (await transaction.get(eventRef)).data() as EventRecord | undefined;
      if (event?.ownerUid !== uid) return null;
      return readTrackRequestCounts(transaction, eventRef, event);
    }, { readOnly: true });
  }
}

/**
 * Reads counts inside a caller's transaction after the caller has checked who may see them. Later host
 * tools, such as the review list, removals, and approvals, can use it to act on the same snapshot.
 */
export async function readTrackRequestCounts(
  transaction: Transaction,
  eventRef: DocumentReference,
  event: EventRecord,
): Promise<EventTrackRequestCounts> {
  const [snapshot, tracklist] = await Promise.all([
    transaction.get(eventRef.collection("songRequests").select("participantId", "trackId", "track", "createdAt")),
    readTracklistParts(transaction, eventRef, event.spotifyTracklist),
  ]);
  const counts = countTrackRequests(snapshot.docs.map((doc) => doc.data() as CountedRequest));
  return { ...splitByTracklist(counts, tracklist), tracklistSynced: tracklist !== null, totalRequests: snapshot.size };
}

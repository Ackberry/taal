import "server-only";

import { getFirestore, type DocumentReference, type Firestore, type Transaction } from "firebase-admin/firestore";
import { getFirebaseAdminApp } from "../firebase/admin.ts";
import type { SpotifyPlaylistTrack } from "../spotify/playlists.ts";
import type { SpotifyTrack } from "../spotify/track.ts";
import { isEventId, type EventRecord } from "./event-record.ts";
import { readTracklistParts } from "./event-tracklist.ts";
import type { SongRequestRecord } from "./song-request-record.ts";

/** One song's requests at one event, counted once per verified account. */
export type TrackRequestCount = {
  /** The track ID of the song's earliest request. */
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
export type CountedRequest = Pick<SongRequestRecord, "participantId" | "trackId" | "requestedTrackId" | "track" | "createdAt">;

/**
 * One song's requests. A song is every track ID joined by relinking: a request links its `trackId` to
 * its `requestedTrackId`, and chains of links join into one song.
 */
export type SongRequestGroup = {
  /** Every track ID of the song, stored or requested. */
  trackIds: ReadonlySet<string>;
  /** The song's requests, earliest first, ties broken by track ID. */
  requests: CountedRequest[];
};

function earliestFirst(first: CountedRequest, second: CountedRequest): number {
  return first.createdAt.toMillis() - second.createdAt.toMillis() || first.trackId.localeCompare(second.trackId);
}

/** Groups an event's requests by song, joining track IDs through relinking with a union-find. */
export function groupRequestsBySong(requests: Iterable<CountedRequest>): SongRequestGroup[] {
  const parent = new Map<string, string>();
  const find = (id: string): string => {
    const next = parent.get(id) ?? id;
    if (next === id) return id;
    const root = find(next);
    parent.set(id, root);
    return root;
  };

  const all = [...requests];
  for (const { trackId, requestedTrackId } of all) {
    if (!requestedTrackId) continue;
    const [first, second] = [find(trackId), find(requestedTrackId)];
    if (first !== second) parent.set(second, first);
  }

  const songs = new Map<string, { trackIds: Set<string>; requests: CountedRequest[] }>();
  for (const request of all) {
    const key = find(request.trackId);
    const song = songs.get(key) ?? { trackIds: new Set<string>(), requests: [] };
    songs.set(key, song);
    song.trackIds.add(request.trackId);
    if (request.requestedTrackId) song.trackIds.add(request.requestedTrackId);
    song.requests.push(request);
  }
  return [...songs.values()].map((song) => ({ ...song, requests: song.requests.sort(earliestFirst) }));
}

/**
 * Maps each requested track ID whose song is on the playlist to that song's playlist row: the earliest of the
 * song's IDs in playlist order, as in `splitByTracklist`. IDs of songs not on the playlist are absent.
 */
export function linkedRowsBySong(
  requests: Iterable<CountedRequest>,
  tracklist: Pick<SpotifyPlaylistTrack, "id">[] | null,
): Map<string, string> {
  const position = new Map<string, number>();
  for (const { id } of tracklist ?? []) if (!position.has(id)) position.set(id, position.size);

  const rows = new Map<string, string>();
  for (const { trackIds } of groupRequestsBySong(requests)) {
    let row: { trackId: string; at: number } | null = null;
    for (const trackId of trackIds) {
      const at = position.get(trackId);
      if (at !== undefined && (row === null || at < row.at)) row = { trackId, at };
    }
    if (row) for (const trackId of trackIds) rows.set(trackId, row.trackId);
  }
  return rows;
}

/**
 * Splits songs by the synced tracklist. A song with any track ID on the playlist counts on exactly one
 * row, at the earliest of its IDs in playlist order; other copies on the playlist show no count. Any
 * other song gets one review row from its earliest request. Each account counts once per song.
 * With no tracklist, every song needs review.
 */
export function splitByTracklist(
  songs: SongRequestGroup[],
  tracklist: SpotifyPlaylistTrack[] | null,
): Pick<EventTrackRequestCounts, "review" | "onPlaylist"> {
  const position = new Map<string, number>();
  for (const { id } of tracklist ?? []) if (!position.has(id)) position.set(id, position.size);

  const onPlaylist: (PlaylistTrackRequestCount & { at: number })[] = [];
  const review: TrackRequestCount[] = [];
  for (const { trackIds, requests } of songs) {
    const requestCount = new Set(requests.map(({ participantId }) => participantId)).size;
    let row: { trackId: string; at: number } | null = null;
    for (const trackId of trackIds) {
      const at = position.get(trackId);
      if (at !== undefined && (row === null || at < row.at)) row = { trackId, at };
    }
    if (row) {
      onPlaylist.push({ ...row, requestCount });
      continue;
    }
    const [first] = requests;
    review.push({
      trackId: first.trackId, track: first.track, requestCount, firstRequestedAt: first.createdAt.toDate().toISOString(),
    });
  }

  review.sort((first, second) =>
    second.requestCount - first.requestCount || first.firstRequestedAt.localeCompare(second.firstRequestedAt) ||
    first.trackId.localeCompare(second.trackId));
  return {
    review,
    onPlaylist: onPlaylist.sort((first, second) => first.at - second.at)
      .map(({ trackId, requestCount }) => ({ trackId, requestCount })),
  };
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
    transaction.get(eventRef.collection("songRequests")
      .select("participantId", "trackId", "requestedTrackId", "track", "createdAt")),
    readTracklistParts(transaction, eventRef, event.spotifyTracklist),
  ]);
  const songs = groupRequestsBySong(snapshot.docs.map((doc) => doc.data() as CountedRequest));
  return { ...splitByTracklist(songs, tracklist), tracklistSynced: tracklist !== null, totalRequests: snapshot.size };
}

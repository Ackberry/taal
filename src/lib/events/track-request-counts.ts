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
type CountedRequest = Pick<SongRequestRecord, "participantId" | "trackId" | "requestedTrackId" | "track" | "createdAt">;

/** One track's requests with the accounts and requested IDs needed to match it to the playlist. */
export type TrackRequestGroup = TrackRequestCount & {
  participantIds: ReadonlySet<string>;
  /** IDs guests asked for that Spotify relinked to `trackId`. */
  requestedTrackIds: ReadonlySet<string>;
};

/**
 * Groups requests by Spotify track. Request IDs already allow one request per account and track, but
 * counting distinct participant IDs keeps the count right even if a record were duplicated.
 */
export function countTrackRequests(requests: Iterable<CountedRequest>): TrackRequestGroup[] {
  const groups = new Map<string, { first: CountedRequest; accounts: Set<string>; requested: Set<string> }>();
  for (const request of requests) {
    let group = groups.get(request.trackId);
    if (!group) {
      group = { first: request, accounts: new Set(), requested: new Set() };
      groups.set(request.trackId, group);
    } else if (request.createdAt.toMillis() < group.first.createdAt.toMillis()) {
      group.first = request;
    }
    group.accounts.add(request.participantId);
    if (request.requestedTrackId && request.requestedTrackId !== request.trackId) {
      group.requested.add(request.requestedTrackId);
    }
  }

  return [...groups.values()].map(({ first, accounts, requested }) => ({
    trackId: first.trackId,
    track: first.track,
    requestCount: accounts.size,
    firstRequestedAt: first.createdAt.toDate().toISOString(),
    participantIds: accounts,
    requestedTrackIds: requested,
  }));
}

/** Joins track IDs that requests link through relinking, so one guest's copies are seen as one song. */
function linkedTracks(groups: TrackRequestGroup[]) {
  const parent = new Map<string, string>();
  const find = (id: string): string => {
    const next = parent.get(id) ?? id;
    if (next === id) return id;
    const root = find(next);
    parent.set(id, root);
    return root;
  };
  for (const { trackId, requestedTrackIds } of groups) {
    for (const id of requestedTrackIds) {
      const [first, second] = [find(trackId), find(id)];
      if (first !== second) parent.set(second, first);
    }
  }
  return find;
}

/**
 * Splits counts by the synced tracklist. A group matches the playlist by its own track ID first, then by
 * the earliest playlist position among the IDs guests asked for before Spotify relinked them. Each group
 * counts toward one playlist row only, and groups that share a row are combined by distinct account.
 * Within copies linked by relinking, an account counts once, on the earliest matching row.
 * With no tracklist, every requested track needs review.
 */
export function splitByTracklist(
  groups: TrackRequestGroup[],
  tracklist: SpotifyPlaylistTrack[] | null,
): Pick<EventTrackRequestCounts, "review" | "onPlaylist"> {
  const position = new Map<string, number>();
  for (const { id } of tracklist ?? []) if (!position.has(id)) position.set(id, position.size);
  const song = linkedTracks(groups);

  // For each song and account, the earliest playlist row the account's requests match.
  const accountRows = new Map<string, Map<string, string>>();
  const review: TrackRequestCount[] = [];
  for (const { participantIds, requestedTrackIds, ...count } of groups) {
    let row = position.has(count.trackId) ? count.trackId : null;
    if (row === null) {
      for (const id of requestedTrackIds) {
        const at = position.get(id);
        if (at !== undefined && (row === null || at < position.get(row)!)) row = id;
      }
    }
    if (row === null) {
      review.push(count);
      continue;
    }
    const key = song(count.trackId);
    const rowsByAccount = accountRows.get(key) ?? new Map<string, string>();
    accountRows.set(key, rowsByAccount);
    for (const account of participantIds) {
      const current = rowsByAccount.get(account);
      if (current === undefined || position.get(row)! < position.get(current)!) rowsByAccount.set(account, row);
    }
  }

  const rowCounts = new Map<string, number>();
  for (const rowsByAccount of accountRows.values()) {
    for (const row of rowsByAccount.values()) rowCounts.set(row, (rowCounts.get(row) ?? 0) + 1);
  }
  const onPlaylist = [...rowCounts]
    .sort(([first], [second]) => position.get(first)! - position.get(second)!)
    .map(([trackId, requestCount]) => ({ trackId, requestCount }));
  review.sort((first, second) =>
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
    transaction.get(eventRef.collection("songRequests")
      .select("participantId", "trackId", "requestedTrackId", "track", "createdAt")),
    readTracklistParts(transaction, eventRef, event.spotifyTracklist),
  ]);
  const counts = countTrackRequests(snapshot.docs.map((doc) => doc.data() as CountedRequest));
  return { ...splitByTracklist(counts, tracklist), tracklistSynced: tracklist !== null, totalRequests: snapshot.size };
}

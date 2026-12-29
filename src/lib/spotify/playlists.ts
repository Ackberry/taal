import "server-only";

import { SpotifyPlaylistError } from "./client.ts";
import type { SpotifyPlaylistAccess } from "./connections.ts";
import { isSpotifyTrackId } from "./track.ts";

const apiOrigin = "https://api.spotify.com";
const playlistListPath = "/v1/me/playlists";
const maxPlaylistOffset = 100_000;

export type PlaylistSummary = { id: string; name: string };
export type SpotifyPlaylistTrack = { id: string; name: string; artists: string[] };

export function isSpotifyPlaylistOffset(value: number): boolean {
  return Number.isSafeInteger(value) && value >= 0 && value <= maxPlaylistOffset;
}

export function isSpotifyPlaylistId(value: unknown): value is string {
  return typeof value === "string" && /^[A-Za-z0-9]{1,64}$/.test(value);
}

/** Longest wait for one Spotify request. */
export const spotifyRequestTimeoutMs = 10_000;

/**
 * A caller's deadline passed before Spotify finished answering, so the request was never sent or was abandoned.
 * For playlist reads this usually means the playlist has too many pages to read in time.
 */
export class SpotifyPlaylistDeadlineExceeded extends SpotifyPlaylistError {
  constructor() {
    super("spotify_unavailable");
  }
}

/** The time left before `deadline` (milliseconds since the epoch), capped at one request's timeout. */
function requestTimeout(deadline?: number): number {
  if (deadline === undefined) return spotifyRequestTimeoutMs;
  const remaining = deadline - Date.now();
  // Starting a request with no time left would only end in a timeout.
  if (remaining <= 0) throw new SpotifyPlaylistDeadlineExceeded();
  return Math.min(spotifyRequestTimeoutMs, remaining);
}

class SpotifyPlaylistNotFound extends SpotifyPlaylistError {}

async function readSpotifyResource(
  url: URL,
  accessToken: string,
  send: typeof fetch,
  isPlaylist = false,
  deadline?: number,
) {
  const response = await send(url, {
    headers: { authorization: `Bearer ${accessToken}` },
    cache: "no-store",
    redirect: "error",
    signal: AbortSignal.timeout(requestTimeout(deadline)),
  }).catch(() => {
    if (deadline !== undefined && Date.now() >= deadline) throw new SpotifyPlaylistDeadlineExceeded();
    throw new SpotifyPlaylistError("spotify_unavailable");
  });
  if (isPlaylist && response.status === 404) throw new SpotifyPlaylistNotFound("playlist_unavailable");
  if (isPlaylist && response.status === 403) {
    throw new SpotifyPlaylistError("playlist_unavailable");
  }
  if (response.status === 401 || response.status === 403) {
    throw new SpotifyPlaylistError("spotify_reconnect_required");
  }
  if (!response.ok) throw new SpotifyPlaylistError("spotify_unavailable");
  return response.json().catch(() => { throw new SpotifyPlaylistError("spotify_unavailable"); });
}

async function getCurrentSpotifyUserId(access: SpotifyPlaylistAccess, send: typeof fetch, deadline?: number): Promise<string> {
  const profile = await readSpotifyResource(new URL("/v1/me", apiOrigin), access.accessToken, send, false, deadline);
  if (profile?.account_id !== access.accountId) throw new SpotifyPlaylistError("spotify_reconnect_required");
  if (typeof profile.id !== "string" || !profile.id) throw new SpotifyPlaylistError("spotify_unavailable");
  return profile.id;
}

function summarizeOwnedPlaylist(value: unknown, userId: string): PlaylistSummary | null {
  const playlist = value as { id?: unknown; name?: unknown; owner?: { id?: unknown } } | null;
  if (playlist?.owner?.id !== userId || !isSpotifyPlaylistId(playlist.id) || typeof playlist.name !== "string") {
    return null;
  }
  return { id: playlist.id, name: playlist.name };
}

function readNextOffset(next: unknown, offset: number, path: string): number | null {
  if (next === null) return null;
  const url = typeof next === "string" ? URL.parse(next) : null;
  const value = url?.searchParams.get("offset");
  const nextOffset = value && /^\d+$/.test(value) ? Number(value) : NaN;
  if (url?.origin !== apiOrigin || url.pathname !== path ||
      !isSpotifyPlaylistOffset(nextOffset) || nextOffset <= offset) {
    throw new SpotifyPlaylistError("spotify_unavailable");
  }
  return nextOffset;
}

export async function listOwnedSpotifyPlaylists(
  access: SpotifyPlaylistAccess,
  offset = 0,
  send: typeof fetch = fetch,
): Promise<{ playlists: PlaylistSummary[]; nextOffset: number | null }> {
  if (!isSpotifyPlaylistOffset(offset)) {
    throw new RangeError("Invalid Spotify playlist offset");
  }

  const userId = await getCurrentSpotifyUserId(access, send);
  const url = new URL(playlistListPath, apiOrigin);
  url.search = new URLSearchParams({ limit: "50", offset: String(offset) }).toString();
  const page = await readSpotifyResource(url, access.accessToken, send);
  if (!Array.isArray(page?.items)) throw new SpotifyPlaylistError("spotify_unavailable");

  const playlists = page.items.flatMap((item: unknown) => {
    const playlist = summarizeOwnedPlaylist(item, userId);
    return playlist ? [playlist] : [];
  });
  return { playlists, nextOffset: readNextOffset(page.next, offset, playlistListPath) };
}

export async function getOwnedSpotifyPlaylist(
  access: SpotifyPlaylistAccess,
  playlistId: string,
  send: typeof fetch = fetch,
): Promise<PlaylistSummary> {
  if (!isSpotifyPlaylistId(playlistId)) throw new SpotifyPlaylistError("playlist_unavailable");

  const userId = await getCurrentSpotifyUserId(access, send);
  const url = new URL(`/v1/playlists/${playlistId}`, apiOrigin);
  url.searchParams.set("fields", "id,name,owner(id)");
  const playlist = summarizeOwnedPlaylist(await readSpotifyResource(url, access.accessToken, send, true), userId);
  if (!playlist || playlist.id !== playlistId) throw new SpotifyPlaylistError("playlist_unavailable");
  return playlist;
}

/** Unfollow one owned playlist. A missing playlist already satisfies the removal request. */
export async function removeOwnedSpotifyPlaylist(
  access: SpotifyPlaylistAccess,
  playlistId: string,
  send: typeof fetch = fetch,
): Promise<void> {
  try {
    await getOwnedSpotifyPlaylist(access, playlistId, send);
  } catch (error) {
    if (error instanceof SpotifyPlaylistNotFound) return;
    throw error;
  }

  const url = new URL("/v1/me/library", apiOrigin);
  url.searchParams.set("uris", `spotify:playlist:${playlistId}`);
  const response = await send(url, {
    method: "DELETE",
    headers: { authorization: `Bearer ${access.accessToken}` },
    cache: "no-store",
    redirect: "error",
    signal: AbortSignal.timeout(spotifyRequestTimeoutMs),
  }).catch(() => { throw new SpotifyPlaylistError("spotify_unavailable"); });

  if (response.ok || response.status === 404) return;
  if (response.status === 401 || response.status === 403) throw new SpotifyPlaylistError("spotify_reconnect_required");
  if (response.status === 429) throw new SpotifyPlaylistError("spotify_rate_limited", readRetryAfter(response));
  throw new SpotifyPlaylistError("spotify_unavailable");
}

async function readOwnedPlaylistSnapshot(
  access: SpotifyPlaylistAccess,
  playlistId: string,
  userId: string,
  send: typeof fetch,
  deadline?: number,
): Promise<string> {
  const url = new URL(`/v1/playlists/${playlistId}`, apiOrigin);
  url.searchParams.set("fields", "id,owner(id),snapshot_id");
  const playlist = await readSpotifyResource(url, access.accessToken, send, true, deadline);
  if (playlist?.id !== playlistId || playlist.owner?.id !== userId) {
    throw new SpotifyPlaylistError("playlist_unavailable");
  }
  if (typeof playlist.snapshot_id !== "string" || !playlist.snapshot_id) {
    throw new SpotifyPlaylistError("spotify_unavailable");
  }
  return playlist.snapshot_id;
}

function readPlaylistTrack(entry: unknown): SpotifyPlaylistTrack | null {
  if (!entry || typeof entry !== "object" || !("item" in entry)) {
    throw new SpotifyPlaylistError("spotify_unavailable");
  }
  const track = entry.item;
  if (track === null) return null;
  if (!track || typeof track !== "object" || !("type" in track) || typeof track.type !== "string") {
    throw new SpotifyPlaylistError("spotify_unavailable");
  }
  if (track.type !== "track") return null;

  const { id, uri, name, artists } = track as { id?: unknown; uri?: unknown; name?: unknown; artists?: unknown };
  const local = "is_local" in entry && entry.is_local === true;
  // Local files have a Spotify URI but no catalog ID.
  const trackId = local ? uri : id;
  if (typeof trackId !== "string" || !trackId || (!local && typeof name !== "string") || !Array.isArray(artists)) {
    throw new SpotifyPlaylistError("spotify_unavailable");
  }
  const credits = artists.flatMap((artist: unknown) => {
    if (artist && typeof artist === "object" && "name" in artist) {
      if (typeof artist.name === "string") return [artist.name];
      if (local && artist.name === null) return [];
    }
    throw new SpotifyPlaylistError("spotify_unavailable");
  });
  return { id: trackId, name: typeof name === "string" ? name : "", artists: credits };
}

/**
 * Reads every track of an owned playlist from one unchanged snapshot. With a `deadline` (milliseconds since the
 * epoch), no request starts after it and none runs past it, so a large playlist fails with `spotify_unavailable`
 * instead of outlasting a caller's reservation.
 */
export async function readOwnedSpotifyPlaylistTracks(
  access: SpotifyPlaylistAccess,
  playlistId: string,
  send: typeof fetch = fetch,
  deadline?: number,
): Promise<SpotifyPlaylistTrack[]> {
  if (!isSpotifyPlaylistId(playlistId)) throw new SpotifyPlaylistError("playlist_unavailable");
  const userId = await getCurrentSpotifyUserId(access, send, deadline);
  const snapshot = await readOwnedPlaylistSnapshot(access, playlistId, userId, send, deadline);
  const path = `/v1/playlists/${playlistId}/items`;
  const url = new URL(path, apiOrigin);
  url.searchParams.set("limit", "50");
  url.searchParams.set("fields", "next,items(is_local,item(type,id,uri,name,artists(name)))");

  const tracks = new Map<string, SpotifyPlaylistTrack>();
  let offset: number | null = 0;
  while (offset !== null) {
    url.searchParams.set("offset", String(offset));
    const page = await readSpotifyResource(url, access.accessToken, send, true, deadline);
    if (!Array.isArray(page?.items)) throw new SpotifyPlaylistError("spotify_unavailable");
    for (const entry of page.items) {
      const track = readPlaylistTrack(entry);
      if (track && !tracks.has(track.id)) tracks.set(track.id, track);
    }
    offset = readNextOffset(page.next, offset, path);
  }

  if (snapshot !== await readOwnedPlaylistSnapshot(access, playlistId, userId, send, deadline)) {
    throw new SpotifyPlaylistError("spotify_unavailable");
  }
  return [...tracks.values()];
}

export type ReconciliationOptions = {
  deadline?: number;
  /** All known Spotify IDs of each selected song, including relinked copies. */
  songs?: ReadonlyMap<string, { trackIds: ReadonlySet<string> }>;
};

/**
 * After an uncertain write, use one fresh playlist read for both the tracklist and the retry.
 * Let read failures propagate: an incomplete snapshot can't establish which tracks are missing.
 */
export async function reconcileSpotifyApproval(
  access: SpotifyPlaylistAccess,
  playlistId: string,
  selectedTrackIds: readonly string[],
  send: typeof fetch = fetch,
  options: ReconciliationOptions = {},
) {
  const tracks = await readOwnedSpotifyPlaylistTracks(access, playlistId, send, options.deadline);
  const present = new Set(tracks.map(({ id }) => id));
  const confirmedTrackIds: string[] = [];
  const remainingTrackIds: string[] = [];
  for (const id of new Set(selectedTrackIds)) {
    const aliases = options.songs?.get(id)?.trackIds;
    if (present.has(id) || (aliases && [...aliases].some((alias) => present.has(alias)))) confirmedTrackIds.push(id);
    else remainingTrackIds.push(id);
  }
  return { tracks, confirmedTrackIds, remainingTrackIds };
}

/**
 * Spotify may have created the playlist, but Taal could not confirm it: the request timed out, the connection
 * failed, Spotify answered with a server error, or the success response was unreadable.
 */
export class SpotifyPlaylistCreationUncertain extends SpotifyPlaylistError {
  constructor() {
    super("spotify_unavailable");
  }
}

const maxRetryAfterSeconds = 3_600;

function readRetryAfter(response: Response): number {
  const value = response.headers.get("retry-after");
  const seconds = value && /^\d+$/.test(value) ? Number(value) : 1;
  return Math.min(Math.max(seconds, 1), maxRetryAfterSeconds);
}

/**
 * Requests private visibility, but Spotify can return a public playlist on subsequent reads.
 * Spotify offers no idempotency key for this endpoint. After `SpotifyPlaylistCreationUncertain`,
 * check the description marker before creating another playlist, regardless of visibility.
 */
export async function createOwnedSpotifyPlaylist(
  access: SpotifyPlaylistAccess,
  { name, description }: { name: string; description: string },
  send: typeof fetch = fetch,
): Promise<PlaylistSummary> {
  const userId = await getCurrentSpotifyUserId(access, send);
  let response: Response;
  try {
    response = await send(new URL("/v1/me/playlists", apiOrigin), {
      method: "POST",
      headers: { authorization: `Bearer ${access.accessToken}`, "content-type": "application/json" },
      body: JSON.stringify({ name, description, public: false }),
      cache: "no-store",
      redirect: "error",
      signal: AbortSignal.timeout(10_000),
    });
  } catch {
    throw new SpotifyPlaylistCreationUncertain();
  }
  // Spotify rejected these requests before creating anything.
  if (response.status === 401 || response.status === 403) throw new SpotifyPlaylistError("spotify_reconnect_required");
  if (response.status === 429) throw new SpotifyPlaylistError("spotify_rate_limited", readRetryAfter(response));
  if (response.status >= 500) throw new SpotifyPlaylistCreationUncertain();
  if (!response.ok) throw new SpotifyPlaylistError("spotify_unavailable");

  const playlist = summarizeOwnedPlaylist(await response.json().catch(() => null), userId);
  if (!playlist) throw new SpotifyPlaylistCreationUncertain();
  return playlist;
}

/**
 * Looks through the first `maxPages` pages of the account's playlists for one it owns whose description
 * contains one of `markers`. Spotify documents `description` as possibly `null`, so a miss is not proof that
 * no such playlist exists.
 */
export async function findOwnedSpotifyPlaylistByMarker(
  access: SpotifyPlaylistAccess,
  markers: string[],
  send: typeof fetch = fetch,
  maxPages = 2,
): Promise<PlaylistSummary | null> {
  if (!markers.length) return null;
  const userId = await getCurrentSpotifyUserId(access, send);
  const url = new URL(playlistListPath, apiOrigin);
  let offset: number | null = 0;
  for (let page = 0; page < maxPages && offset !== null; page++) {
    url.search = new URLSearchParams({ limit: "50", offset: String(offset) }).toString();
    const result = await readSpotifyResource(url, access.accessToken, send);
    if (!Array.isArray(result?.items)) throw new SpotifyPlaylistError("spotify_unavailable");
    for (const item of result.items) {
      const description = (item as { description?: unknown } | null)?.description;
      const playlist = summarizeOwnedPlaylist(item, userId);
      if (playlist && typeof description === "string" && markers.some((marker) => description.includes(marker))) {
        return playlist;
      }
    }
    offset = readNextOffset(result.next, offset, playlistListPath);
  }
  return null;
}

/**
 * Spotify may have added the tracks, but Taal could not confirm it: the request timed out, the connection
 * failed, Spotify answered with a server error, or the success response was unreadable.
 */
export class SpotifyPlaylistAddUncertain extends SpotifyPlaylistError {
  /** `retryAfter` is in seconds: how long a caller holds further adds while the outcome may still change. */
  constructor(retryAfter?: number) {
    super("spotify_unavailable", retryAfter);
  }
}

/** The most items Spotify adds in one request. */
export const spotifyAddItemsLimit = 100;

/**
 * Appends tracks, in order, to a playlist with `POST /v1/playlists/{id}/items`. Spotify accepts duplicates and
 * documents no idempotency key, so callers must check the playlist first and must not retry blindly after
 * `SpotifyPlaylistAddUncertain`. The request is not sent once `deadline` has passed
 * (`SpotifyPlaylistDeadlineExceeded`, nothing added), and it is abandoned at the deadline.
 */
export async function addSpotifyPlaylistTracks(
  access: SpotifyPlaylistAccess,
  playlistId: string,
  trackIds: string[],
  send: typeof fetch = fetch,
  deadline?: number,
): Promise<string> {
  if (!isSpotifyPlaylistId(playlistId)) throw new SpotifyPlaylistError("playlist_unavailable");
  if (trackIds.length === 0 || trackIds.length > spotifyAddItemsLimit || !trackIds.every(isSpotifyTrackId)) {
    throw new RangeError("Invalid Spotify track batch");
  }
  const timeout = requestTimeout(deadline);
  let response: Response;
  try {
    response = await send(new URL(`/v1/playlists/${playlistId}/items`, apiOrigin), {
      method: "POST",
      headers: { authorization: `Bearer ${access.accessToken}`, "content-type": "application/json" },
      body: JSON.stringify({ uris: trackIds.map((id) => `spotify:track:${id}`) }),
      cache: "no-store",
      redirect: "error",
      signal: AbortSignal.timeout(timeout),
    });
  } catch {
    throw new SpotifyPlaylistAddUncertain();
  }
  // Spotify rejected these requests before adding anything.
  if (response.status === 401) throw new SpotifyPlaylistError("spotify_reconnect_required");
  if (response.status === 403 || response.status === 404) throw new SpotifyPlaylistError("playlist_unavailable");
  if (response.status === 429) throw new SpotifyPlaylistError("spotify_rate_limited", readRetryAfter(response));
  if (response.status >= 500) throw new SpotifyPlaylistAddUncertain();
  if (!response.ok) throw new SpotifyPlaylistError("spotify_unavailable");

  const result = await response.json().catch(() => null);
  if (typeof result?.snapshot_id !== "string" || !result.snapshot_id) throw new SpotifyPlaylistAddUncertain();
  return result.snapshot_id;
}

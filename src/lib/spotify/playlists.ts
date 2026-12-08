import "server-only";

import { SpotifyPlaylistError } from "./client.ts";
import type { SpotifyPlaylistAccess } from "./connections.ts";

const apiOrigin = "https://api.spotify.com";
const playlistListPath = "/v1/me/playlists";
const maxPlaylistOffset = 100_000;

export type PlaylistSummary = { id: string; name: string };

export function isSpotifyPlaylistOffset(value: number): boolean {
  return Number.isSafeInteger(value) && value >= 0 && value <= maxPlaylistOffset;
}

export function isSpotifyPlaylistId(value: unknown): value is string {
  return typeof value === "string" && /^[A-Za-z0-9]{1,64}$/.test(value);
}

async function readSpotifyResource(
  url: URL,
  accessToken: string,
  send: typeof fetch,
  isPlaylist = false,
) {
  const response = await send(url, {
    headers: { authorization: `Bearer ${accessToken}` },
    cache: "no-store",
    redirect: "error",
    signal: AbortSignal.timeout(10_000),
  }).catch(() => { throw new SpotifyPlaylistError("spotify_unavailable"); });
  if (isPlaylist && (response.status === 403 || response.status === 404)) {
    throw new SpotifyPlaylistError("playlist_unavailable");
  }
  if (response.status === 401 || response.status === 403) {
    throw new SpotifyPlaylistError("spotify_reconnect_required");
  }
  if (!response.ok) throw new SpotifyPlaylistError("spotify_unavailable");
  return response.json().catch(() => { throw new SpotifyPlaylistError("spotify_unavailable"); });
}

async function getCurrentSpotifyUserId(access: SpotifyPlaylistAccess, send: typeof fetch): Promise<string> {
  const profile = await readSpotifyResource(new URL("/v1/me", apiOrigin), access.accessToken, send);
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

function readNextOffset(next: unknown, offset: number): number | null {
  if (next === null) return null;
  const url = typeof next === "string" ? URL.parse(next) : null;
  const value = url?.searchParams.get("offset");
  const nextOffset = value && /^\d+$/.test(value) ? Number(value) : NaN;
  if (url?.origin !== apiOrigin || url.pathname !== playlistListPath ||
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
  return { playlists, nextOffset: readNextOffset(page.next, offset) };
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

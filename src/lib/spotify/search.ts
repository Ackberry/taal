import "server-only";

import type { SpotifyAppCredentials } from "./client.ts";
import { SpotifyCatalogError, type SpotifyAppTokens } from "./app-token.ts";
import { requestSpotifyCatalog, spotifyApiUrl } from "./catalog.ts";
import { readSpotifyTrack, type SpotifyTrack } from "./track.ts";

/** Spotify Development Mode returns at most ten search results per request. */
export const maxTrackSearchResults = 10;
export const maxTrackSearchQueryLength = 100;

/**
 * Normalizes a guest's search text by collapsing whitespace. Returns `null` for blank or overlong input
 * and for Unicode control or format characters.
 */
export function parseTrackSearchQuery(value: unknown): string | null {
  if (typeof value !== "string") return null;
  const query = value.normalize("NFC").replace(/\s+/g, " ").trim();
  if (!query || query.length > maxTrackSearchQueryLength || /[\p{Cc}\p{Cf}]/u.test(query)) return null;
  return query;
}

/**
 * Searches Spotify's catalog with the app's client-credentials token. Returns up to ten tracks, or an
 * empty array when nothing matches. Throws `SpotifyCatalogError` when Spotify cannot answer.
 */
export async function searchSpotifyTracks(
  credentials: SpotifyAppCredentials,
  query: string,
  tokens: SpotifyAppTokens,
  send: typeof fetch = fetch,
): Promise<SpotifyTrack[]> {
  const url = spotifyApiUrl("/v1/search", { q: query, type: "track", limit: String(maxTrackSearchResults) });
  const response = await requestSpotifyCatalog(credentials, url, tokens, send);
  if (!response.ok) throw new SpotifyCatalogError();

  const body = await response.json().catch(() => null);
  const items: unknown = body?.tracks?.items;
  if (!Array.isArray(items)) throw new SpotifyCatalogError();

  const tracks = new Map<string, SpotifyTrack>();
  for (const item of items) {
    // Spotify can return null or partial entries; skip them instead of failing the search.
    const track = readSpotifyTrack(item);
    if (track && !tracks.has(track.id)) tracks.set(track.id, track);
  }
  return [...tracks.values()].slice(0, maxTrackSearchResults);
}

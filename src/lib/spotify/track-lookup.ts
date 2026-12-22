import "server-only";

import type { SpotifyAppCredentials } from "./client.ts";
import { SpotifyCatalogError, type SpotifyAppTokens } from "./app-token.ts";
import { requestSpotifyCatalog, spotifyApiUrl } from "./catalog.ts";
import { isSpotifyTrackId, readSpotifyTrack, type SpotifyTrack } from "./track.ts";

// Taal runs for U.S. guests. Spotify reports `is_playable` and relinks tracks only when a market is given,
// and an app (client-credentials) token has no user market to fall back on.
const trackMarket = "US";

/**
 * Reads one catalog track by ID with the app's client-credentials token. With a market, Spotify can answer
 * with a playable copy under another ID; that copy is returned. Returns `null` when Spotify has no such
 * track or reports it as unplayable in the U.S. market, or when the result is not a valid catalog track.
 * Throws `SpotifyCatalogError` when Spotify cannot answer.
 */
export async function getSpotifyTrack(
  credentials: SpotifyAppCredentials,
  id: string,
  tokens: SpotifyAppTokens,
  send: typeof fetch = fetch,
): Promise<SpotifyTrack | null> {
  if (!isSpotifyTrackId(id)) return null;

  const response = await requestSpotifyCatalog(credentials, spotifyApiUrl(`/v1/tracks/${id}`, { market: trackMarket }), tokens, send);
  // Spotify answers 404 for an unknown ID and 400 for an ID it refuses.
  if (response.status === 404 || response.status === 400) return null;
  if (!response.ok) throw new SpotifyCatalogError();

  const body = await response.json().catch(() => { throw new SpotifyCatalogError(); });
  const track = readSpotifyTrack(body);
  if (!track || body.is_playable === false) return null;
  if (track.id === id) return track;
  // With a market Spotify may relink to a playable copy with another ID. Spotify's February 2026 changes
  // list `linked_from` as removed, so the copy is accepted without it. A `linked_from` that names a
  // different ID contradicts this exact-ID lookup, so that answer is refused.
  const linkedFrom: unknown = body.linked_from?.id;
  return typeof linkedFrom === "string" && linkedFrom !== id ? null : track;
}

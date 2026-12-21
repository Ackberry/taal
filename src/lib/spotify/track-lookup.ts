import "server-only";

import type { SpotifyAppCredentials } from "./client.ts";
import { SpotifyCatalogError, type SpotifyAppTokens } from "./app-token.ts";
import { requestSpotifyCatalog, spotifyApiUrl } from "./catalog.ts";
import { isSpotifyTrackId, readSpotifyTrack, type SpotifyTrack } from "./track.ts";

/**
 * Reads one catalog track by ID with the app's client-credentials token. Returns `null` when Spotify has
 * no such track or reports it as unplayable, or when the result is not a catalog track with that ID.
 * Throws `SpotifyCatalogError` when Spotify cannot answer.
 */
export async function getSpotifyTrack(
  credentials: SpotifyAppCredentials,
  id: string,
  tokens: SpotifyAppTokens,
  send: typeof fetch = fetch,
): Promise<SpotifyTrack | null> {
  if (!isSpotifyTrackId(id)) return null;

  const response = await requestSpotifyCatalog(credentials, spotifyApiUrl(`/v1/tracks/${id}`), tokens, send);
  // Spotify answers 404 for an unknown ID and 400 for an ID it refuses.
  if (response.status === 404 || response.status === 400) return null;
  if (!response.ok) throw new SpotifyCatalogError();

  const body = await response.json().catch(() => { throw new SpotifyCatalogError(); });
  const track = readSpotifyTrack(body);
  if (!track || body.is_playable === false) return null;
  // Without a market Spotify does not relink tracks, but accept a relinked original just in case.
  return track.id === id || body.linked_from?.id === id ? track : null;
}

import "server-only";

import type { SpotifyAppCredentials } from "./client.ts";
import { SpotifyCatalogError, type SpotifyAppTokens } from "./app-token.ts";

const apiOrigin = "https://api.spotify.com";

/** Builds a Spotify Web API URL from a fixed path, so callers never send the app token elsewhere. */
export function spotifyApiUrl(path: string, query?: Record<string, string>): URL {
  const url = new URL(path, apiOrigin);
  if (query) url.search = new URLSearchParams(query).toString();
  return url;
}

/**
 * Sends a catalog `GET` with the app's client-credentials token and returns Spotify's response.
 * A rejected token is replaced and the request retried once. Throws `SpotifyCatalogError` when the
 * token or the request fails; callers interpret every other status themselves.
 */
export async function requestSpotifyCatalog(
  credentials: SpotifyAppCredentials,
  url: URL,
  tokens: SpotifyAppTokens,
  send: typeof fetch = fetch,
): Promise<Response> {
  if (url.origin !== apiOrigin) throw new SpotifyCatalogError();
  for (let attempt = 0; ; attempt += 1) {
    const accessToken = await tokens.get(credentials);
    const response = await send(url, {
      headers: { authorization: `Bearer ${accessToken}` },
      cache: "no-store",
      redirect: "error",
      signal: AbortSignal.timeout(10_000),
    }).catch(() => { throw new SpotifyCatalogError(); });
    if (response.status !== 401) return response;

    // A rotated secret or revoked token: retry once with a fresh token.
    tokens.invalidate(accessToken);
    if (attempt > 0) throw new SpotifyCatalogError();
  }
}

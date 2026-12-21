import "server-only";

import { requestSpotifyTokens, type SpotifyAppCredentials } from "./client.ts";

export class SpotifyCatalogError extends Error {
  readonly code = "spotify_unavailable";

  constructor() {
    super("spotify_unavailable");
  }
}

const expiryMarginMs = 60_000;

type CachedToken = { clientId: string; accessToken: string; expiresAt: number };

/**
 * Caches the app's client-credentials token in server memory. The token reads public catalog data only,
 * so it is never tied to a Taal or Spotify user and never leaves the server.
 */
export class SpotifyAppTokens {
  private cached: CachedToken | null = null;
  private pending: { clientId: string; token: Promise<CachedToken> } | null = null;
  private readonly send;

  constructor(send: typeof fetch = fetch) {
    this.send = send;
  }

  async get(credentials: SpotifyAppCredentials): Promise<string> {
    const cached = this.cached;
    if (cached?.clientId === credentials.clientId && cached.expiresAt - expiryMarginMs > Date.now()) {
      return cached.accessToken;
    }

    // Share one token request between concurrent searches.
    let pending = this.pending;
    if (pending?.clientId !== credentials.clientId) {
      const request = { clientId: credentials.clientId, token: this.request(credentials) };
      pending = this.pending = request;
      request.token.then(
        (token) => { if (this.pending === request) this.cached = token; },
        () => undefined,
      ).finally(() => { if (this.pending === request) this.pending = null; });
    }
    return (await pending.token).accessToken;
  }

  /** Drops a token Spotify rejected so the next call requests a fresh one. */
  invalidate(accessToken: string): void {
    if (this.cached?.accessToken === accessToken) this.cached = null;
  }

  private async request(credentials: SpotifyAppCredentials): Promise<CachedToken> {
    const response = await requestSpotifyTokens(credentials, new URLSearchParams({
      grant_type: "client_credentials",
    }), this.send).catch(() => { throw new SpotifyCatalogError(); });
    if (!response.ok) throw new SpotifyCatalogError();

    const token = await response.json().catch(() => null);
    if (typeof token?.access_token !== "string" || !token.access_token ||
        !Number.isSafeInteger(token.expires_in) || token.expires_in <= 0 ||
        typeof token.token_type !== "string" || token.token_type.toLowerCase() !== "bearer") {
      throw new SpotifyCatalogError();
    }
    return {
      clientId: credentials.clientId,
      accessToken: token.access_token,
      expiresAt: Date.now() + token.expires_in * 1_000,
    };
  }
}

export const spotifyAppTokens = new SpotifyAppTokens();

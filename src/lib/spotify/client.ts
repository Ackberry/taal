import "server-only";

const accountsOrigin = "https://accounts.spotify.com";

export const spotifyCallbackPath = "/api/host/spotify/callback";
const playlistScopes = [
  "playlist-read-private",
  "playlist-read-collaborative",
  "playlist-modify-private",
  "playlist-modify-public",
];

export type SpotifyAppCredentials = { clientId: string; clientSecret: string };

export function getSpotifyAppCredentials(): SpotifyAppCredentials | null {
  const clientId = process.env.SPOTIFY_CLIENT_ID?.trim();
  const clientSecret = process.env.SPOTIFY_CLIENT_SECRET?.trim();
  return clientId && clientSecret ? { clientId, clientSecret } : null;
}

export function getSpotifyConfig(appOrigin: string) {
  const credentials = getSpotifyAppCredentials();
  if (!credentials) return null;

  return {
    ...credentials,
    redirectUri: new URL(spotifyCallbackPath, appOrigin).href,
  };
}

export type SpotifyConfig = NonNullable<ReturnType<typeof getSpotifyConfig>>;

type SpotifyTokens = {
  accessToken: string;
  refreshToken: string;
  accessTokenExpiresAt: number;
  scopes: string[];
};

export type SpotifyGrant = SpotifyTokens & { accountId: string };

export class SpotifyAuthorizationError extends Error {
  readonly code: "account_unavailable" | "authorization_failed";

  constructor(code: SpotifyAuthorizationError["code"]) {
    super(code);
    this.code = code;
  }
}

export class SpotifyPlaylistError extends Error {
  readonly code: "spotify_reconnect_required" | "playlist_unavailable" | "spotify_unavailable" | "spotify_rate_limited";
  /** Seconds Spotify asked callers to wait, from `Retry-After`. Set only for `spotify_rate_limited`. */
  readonly retryAfter?: number;

  constructor(code: SpotifyPlaylistError["code"], retryAfter?: number) {
    super(code);
    this.code = code;
    if (retryAfter !== undefined) this.retryAfter = retryAfter;
  }
}

export function hasPlaylistScopes(scopes: unknown): scopes is string[] {
  return Array.isArray(scopes) && scopes.every((scope) => typeof scope === "string") &&
    playlistScopes.every((scope) => scopes.includes(scope));
}

export function spotifyAuthorizationUrl(config: SpotifyConfig, state: string): string {
  const url = new URL("/authorize", accountsOrigin);
  url.search = new URLSearchParams({
    client_id: config.clientId,
    response_type: "code",
    redirect_uri: config.redirectUri,
    state,
    show_dialog: "true",
    scope: playlistScopes.join(" "),
  }).toString();
  return url.href;
}

export function requestSpotifyTokens(config: SpotifyAppCredentials, body: URLSearchParams, send: typeof fetch) {
  return send(new URL("/api/token", accountsOrigin), {
    method: "POST",
    headers: {
      authorization: `Basic ${Buffer.from(`${config.clientId}:${config.clientSecret}`).toString("base64")}`,
      "content-type": "application/x-www-form-urlencoded",
    },
    body,
    cache: "no-store",
    redirect: "error",
    signal: AbortSignal.timeout(10_000),
  });
}

async function readSpotifyTokens(response: Response, previous?: SpotifyTokens): Promise<SpotifyTokens | null> {
  const tokens = await response.json().catch(() => null);
  if (typeof tokens?.access_token !== "string" || !tokens.access_token ||
      !Number.isSafeInteger(tokens.expires_in) || tokens.expires_in <= 0 ||
      typeof tokens.token_type !== "string" || tokens.token_type.toLowerCase() !== "bearer") {
    return null;
  }
  const refreshToken = tokens.refresh_token ?? previous?.refreshToken;
  const scopes = tokens.scope === undefined ? previous?.scopes : parseScopes(tokens.scope);
  if (typeof refreshToken !== "string" || !refreshToken || !scopes) return null;

  return {
    accessToken: tokens.access_token,
    refreshToken,
    accessTokenExpiresAt: Date.now() + tokens.expires_in * 1_000,
    scopes,
  };
}

function parseScopes(scope: unknown): string[] | null {
  return typeof scope === "string" ? scope.trim().split(/\s+/) : null;
}

export async function refreshSpotifyTokens(
  config: SpotifyConfig,
  previous: SpotifyTokens,
  send: typeof fetch = fetch,
): Promise<SpotifyTokens> {
  const response = await requestSpotifyTokens(config, new URLSearchParams({
    grant_type: "refresh_token",
    refresh_token: previous.refreshToken,
  }), send).catch(() => { throw new SpotifyPlaylistError("spotify_unavailable"); });

  if (response.status === 400 && (await response.json().catch(() => null))?.error === "invalid_grant") {
    throw new SpotifyPlaylistError("spotify_reconnect_required");
  }
  if (!response.ok) throw new SpotifyPlaylistError("spotify_unavailable");

  const tokens = await readSpotifyTokens(response, previous);
  if (!tokens) throw new SpotifyPlaylistError("spotify_unavailable");
  if (!hasPlaylistScopes(tokens.scopes)) throw new SpotifyPlaylistError("spotify_reconnect_required");
  return tokens;
}

export async function exchangeSpotifyCode(
  config: SpotifyConfig,
  code: string,
  send: typeof fetch = fetch,
): Promise<SpotifyGrant> {
  const response = await requestSpotifyTokens(config, new URLSearchParams({
    grant_type: "authorization_code",
    code,
    redirect_uri: config.redirectUri,
  }), send);
  if (!response.ok) throw new SpotifyAuthorizationError("authorization_failed");
  const tokens = await readSpotifyTokens(response);
  if (!tokens || !hasPlaylistScopes(tokens.scopes)) throw new SpotifyAuthorizationError("authorization_failed");

  // Development Mode can return a token even when Spotify denies API access.
  const profileResponse = await send("https://api.spotify.com/v1/me", {
    headers: { authorization: `Bearer ${tokens.accessToken}` },
    cache: "no-store",
    redirect: "error",
    signal: AbortSignal.timeout(10_000),
  });

  if (profileResponse.status === 403) throw new SpotifyAuthorizationError("account_unavailable");
  if (!profileResponse.ok) throw new SpotifyAuthorizationError("authorization_failed");
  const profile = await profileResponse.json();
  if (typeof profile?.account_id !== "string" || !profile.account_id) {
    throw new SpotifyAuthorizationError("authorization_failed");
  }

  return {
    ...tokens,
    accountId: profile.account_id,
  };
}

import "server-only";

const accountsOrigin = "https://accounts.spotify.com";

export const spotifyCallbackPath = "/api/host/spotify/callback";

export function getSpotifyConfig(appOrigin: string) {
  const clientId = process.env.SPOTIFY_CLIENT_ID?.trim();
  const clientSecret = process.env.SPOTIFY_CLIENT_SECRET?.trim();
  if (!clientId || !clientSecret) return null;

  return {
    clientId,
    clientSecret,
    redirectUri: new URL(spotifyCallbackPath, appOrigin).href,
  };
}

type SpotifyConfig = NonNullable<ReturnType<typeof getSpotifyConfig>>;

export type SpotifyGrant = {
  accountId: string;
  accessToken: string;
  refreshToken: string;
  accessTokenExpiresAt: number;
};

export class SpotifyAuthorizationError extends Error {
  readonly code: "account_unavailable" | "authorization_failed";

  constructor(code: SpotifyAuthorizationError["code"]) {
    super(code);
    this.code = code;
  }
}

export function spotifyAuthorizationUrl(config: SpotifyConfig, state: string): string {
  const url = new URL("/authorize", accountsOrigin);
  url.search = new URLSearchParams({
    client_id: config.clientId,
    response_type: "code",
    redirect_uri: config.redirectUri,
    state,
    show_dialog: "true",
  }).toString();
  return url.href;
}

export async function exchangeSpotifyCode(
  config: SpotifyConfig,
  code: string,
  send: typeof fetch = fetch,
): Promise<SpotifyGrant> {
  const tokenResponse = await send(new URL("/api/token", accountsOrigin), {
    method: "POST",
    headers: {
      authorization: `Basic ${Buffer.from(`${config.clientId}:${config.clientSecret}`).toString("base64")}`,
      "content-type": "application/x-www-form-urlencoded",
    },
    body: new URLSearchParams({
      grant_type: "authorization_code",
      code,
      redirect_uri: config.redirectUri,
    }),
    cache: "no-store",
    redirect: "error",
    signal: AbortSignal.timeout(10_000),
  });

  if (!tokenResponse.ok) throw new SpotifyAuthorizationError("authorization_failed");
  const tokens = await tokenResponse.json();
  if (typeof tokens?.access_token !== "string" || !tokens.access_token ||
      typeof tokens.refresh_token !== "string" || !tokens.refresh_token ||
      !Number.isSafeInteger(tokens.expires_in) || tokens.expires_in <= 0 ||
      typeof tokens.token_type !== "string" || tokens.token_type.toLowerCase() !== "bearer") {
    throw new SpotifyAuthorizationError("authorization_failed");
  }
  const accessTokenExpiresAt = Date.now() + tokens.expires_in * 1_000;

  // Development Mode can return a token even when Spotify denies API access.
  const profileResponse = await send("https://api.spotify.com/v1/me", {
    headers: { authorization: `Bearer ${tokens.access_token}` },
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
    accountId: profile.account_id,
    accessToken: tokens.access_token,
    refreshToken: tokens.refresh_token,
    accessTokenExpiresAt,
  };
}

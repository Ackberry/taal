import { NextResponse } from "next/server";
import { getCurrentSession } from "@/lib/auth/session";
import { getAppOrigin } from "@/lib/http/same-origin";
import { exchangeSpotifyCode, getSpotifyConfig, SpotifyAuthorizationError } from "@/lib/spotify/client";
import { SpotifyConnectionError, SpotifyConnections } from "@/lib/spotify/connections";

export const runtime = "nodejs";

const headers = { "Cache-Control": "no-store", "Referrer-Policy": "no-referrer" };

export async function GET(request: Request) {
  const appOrigin = getAppOrigin();
  if (!appOrigin) return new NextResponse("Spotify connection is currently unavailable.", { status: 503, headers });

  const returnToDashboard = (status: string) => {
    const destination = new URL("/host/events", appOrigin);
    destination.searchParams.set("spotify", status);
    return NextResponse.redirect(destination, { status: 303, headers });
  };

  try {
    const session = await getCurrentSession();
    if (!session) return returnToDashboard("sign_in_required");

    const query = new URL(request.url).searchParams;
    const states = query.getAll("state");
    const codes = query.getAll("code");
    const errors = query.getAll("error");
    const [state] = states;
    const [code] = codes;
    const [providerError] = errors;
    const validResult = (code && codes.length === 1 && !errors.length) ||
      (providerError && errors.length === 1 && !codes.length);
    if (!state || states.length !== 1 || !validResult) {
      return returnToDashboard("invalid_attempt");
    }

    const config = getSpotifyConfig(appOrigin);
    if (!config) return returnToDashboard("spotify_unavailable");

    await new SpotifyConnections().complete(
      session,
      state,
      code ? () => exchangeSpotifyCode(config, code) : null,
    );
    if (code) return returnToDashboard("connected");
    return returnToDashboard(providerError === "access_denied" ? "authorization_denied" : "authorization_failed");
  } catch (error) {
    if (error instanceof SpotifyConnectionError || error instanceof SpotifyAuthorizationError) {
      return returnToDashboard(error.code);
    }
    return returnToDashboard("spotify_unavailable");
  }
}

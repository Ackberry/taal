import { NextResponse } from "next/server";
import { getCurrentSession } from "@/lib/auth/session";
import { checkSameOrigin, getAppOrigin } from "@/lib/http/same-origin";
import { getSpotifyConfig, spotifyAuthorizationUrl } from "@/lib/spotify/client";
import { SpotifyConnectionError, SpotifyConnections } from "@/lib/spotify/connections";

export const runtime = "nodejs";

const headers = { "Cache-Control": "no-store" };

function spotifyError(status: number, code: string, message: string) {
  return NextResponse.json({ code, message }, { status, headers });
}

export async function POST(request: Request) {
  const unavailable = () => spotifyError(503, "spotify_unavailable", "Spotify connection is currently unavailable.");
  const originCheck = checkSameOrigin(request);
  if (originCheck === "invalid") return spotifyError(403, "invalid_origin", "This request couldn’t be verified.");

  const appOrigin = getAppOrigin();
  if (!appOrigin) return unavailable();

  try {
    const session = await getCurrentSession();
    if (!session) return spotifyError(401, "sign_in_required", "Sign in again to connect Spotify.");

    const config = getSpotifyConfig(appOrigin);
    if (!config) return unavailable();

    const state = await new SpotifyConnections().begin(session);
    return NextResponse.json({ authorizationUrl: spotifyAuthorizationUrl(config, state) }, { headers });
  } catch (error) {
    if (error instanceof SpotifyConnectionError) {
      if (error.code === "sign_in_required") {
        return spotifyError(401, error.code, "Sign in again to connect Spotify.");
      }
      if (error.code === "host_approval_required") {
        return spotifyError(403, error.code, "Only approved hosts can connect Spotify.");
      }
    }
    return unavailable();
  }
}

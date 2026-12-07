import { NextResponse } from "next/server";
import { getCurrentSession, type VerifiedSession } from "@/lib/auth/session";
import { EventPlaylistUnavailable, HostEventPlaylist } from "@/lib/events/host-event-playlist";
import { checkSameOrigin, getAppOrigin } from "@/lib/http/same-origin";
import { getSpotifyConfig, SpotifyPlaylistError } from "@/lib/spotify/client";
import { SpotifyConnectionError } from "@/lib/spotify/connections";
import { isSpotifyPlaylistId, isSpotifyPlaylistOffset } from "@/lib/spotify/playlists";

export const runtime = "nodejs";

type PlaylistRoute = RouteContext<"/api/host/events/[eventId]/spotify-playlist">;
const headers = { "Cache-Control": "no-store" };

const spotifyFailures = {
  spotify_reconnect_required: { status: 409, message: "Connect or reconnect Spotify from your host dashboard." },
  playlist_unavailable: { status: 409, message: "This playlist is unavailable. Choose another playlist you own." },
  spotify_unavailable: { status: 503, message: "Spotify playlists are temporarily unavailable. Try again." },
} satisfies Record<SpotifyPlaylistError["code"], { status: number; message: string }>;

function playlistError(status: number, code: string, message: string) {
  return NextResponse.json({ code, message }, { status, headers });
}

function spotifyError(code: SpotifyPlaylistError["code"]) {
  const { status, message } = spotifyFailures[code];
  return playlistError(status, code, message);
}

async function withSession(action: (session: VerifiedSession) => Promise<NextResponse>) {
  try {
    const session = await getCurrentSession();
    if (!session) return playlistError(401, "sign_in_required", "Sign in again to manage this playlist.");
    return await action(session);
  } catch (error) {
    if (error instanceof EventPlaylistUnavailable) {
      return playlistError(404, "event_unavailable", "This event is unavailable.");
    }
    if (error instanceof SpotifyConnectionError) {
      if (error.code === "sign_in_required") {
        return playlistError(401, error.code, "Sign in again to manage this playlist.");
      }
      if (error.code === "host_approval_required") {
        return playlistError(403, error.code, "Only approved hosts can manage event playlists.");
      }
    }
    if (error instanceof SpotifyPlaylistError) return spotifyError(error.code);

    console.error("Taal could not manage the event playlist.");
    return playlistError(503, "events_unavailable", "Event playlists are temporarily unavailable. Try again.");
  }
}

function eventPlaylists() {
  const origin = getAppOrigin();
  return new HostEventPlaylist(origin ? getSpotifyConfig(origin) : null);
}

export async function GET(request: Request, { params }: PlaylistRoute) {
  return withSession(async (session) => {
    const offsets = new URL(request.url).searchParams.getAll("offset");
    const rawOffset = offsets[0] ?? "0";
    const offset = Number(rawOffset);
    if (offsets.length > 1 || !/^\d+$/.test(rawOffset) || !isSpotifyPlaylistOffset(offset)) {
      return playlistError(400, "invalid_input", "Choose a valid playlist page.");
    }

    const { eventId } = await params;
    const { savedPlaylist, choices, warning } = await eventPlaylists().read(eventId, session, offset);
    return NextResponse.json({
      savedPlaylist,
      choices,
      warning: warning ? { code: warning, message: spotifyFailures[warning].message } : null,
    }, { headers });
  });
}

export async function PATCH(request: Request, { params }: PlaylistRoute) {
  const origin = checkSameOrigin(request);
  if (origin === "invalid") return playlistError(403, "invalid_origin", "This request couldn’t be verified.");
  if (origin === "unavailable") return spotifyError("spotify_unavailable");

  return withSession(async (session) => {
    const contentType = request.headers.get("content-type")?.split(";")[0].trim().toLowerCase();
    if (contentType !== "application/json") {
      return playlistError(415, "invalid_content_type", "The request must use JSON.");
    }
    const body: unknown = await request.json().catch(() => null);
    if (!body || typeof body !== "object" || !("playlistId" in body) ||
        Object.keys(body).length !== 1 || !isSpotifyPlaylistId(body.playlistId)) {
      return playlistError(400, "invalid_input", "Choose a Spotify playlist you own.");
    }

    const { eventId } = await params;
    const savedPlaylist = await eventPlaylists().save(eventId, session, body.playlistId);
    return NextResponse.json({ savedPlaylist }, { headers });
  });
}

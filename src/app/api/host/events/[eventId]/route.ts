import { NextResponse } from "next/server";
import { getCurrentSession } from "@/lib/auth/session";
import { HostEventClosure } from "@/lib/events/host-event-closure";
import { getSpotifyConfig } from "@/lib/spotify/client";
import { isSpotifyPlaylistId } from "@/lib/spotify/playlists";
import { checkSameOrigin, getAppOrigin } from "@/lib/http/same-origin";

export const runtime = "nodejs";

const headers = { "Cache-Control": "no-store" };

function closureError(status: number, code: string, message: string) {
  return NextResponse.json({ code, message }, { status, headers });
}

async function readClosureOptions(request: Request): Promise<{ deletePlaylist?: boolean; playlistId?: string } | null> {
  // Next.js can supply an empty stream even when the caller omitted the body.
  const text = await request.text();
  if (text === "") return {};
  try {
    const body = JSON.parse(text);
    if (!body || typeof body !== "object" || Array.isArray(body) ||
        Object.keys(body).some((key) => key !== "deletePlaylist" && key !== "playlistId") ||
        (body.deletePlaylist !== undefined && typeof body.deletePlaylist !== "boolean") ||
        (body.playlistId !== undefined && (!body.deletePlaylist || !isSpotifyPlaylistId(body.playlistId)))) {
      return null;
    }
    return body;
  } catch {
    return null;
  }
}

export async function DELETE(request: Request, { params }: RouteContext<"/api/host/events/[eventId]">) {
  const origin = checkSameOrigin(request);
  if (origin === "invalid") return closureError(403, "invalid_origin", "This request couldn’t be verified.");
  if (origin === "unavailable") return closureError(503, "events_unavailable", "Event deletion is unavailable.");

  try {
    const session = await getCurrentSession();
    if (!session) return closureError(401, "sign_in_required", "Sign in again to delete the event.");

    const body = await readClosureOptions(request);
    if (!body) {
      return closureError(400, "invalid_input", "Invalid playlist deletion options.");
    }

    const { eventId } = await params;
    const appOrigin = getAppOrigin();
    const result = await new HostEventClosure().close(eventId, session, body.deletePlaylist ? {
      config: appOrigin ? getSpotifyConfig(appOrigin) : null,
      expectedPlaylistId: body.playlistId,
    } : undefined);
    if (result === "unavailable") {
      return closureError(404, "event_unavailable", "This event is unavailable.");
    }
    if (result === "playlist_removal_failed") {
      return NextResponse.json({
        code: result,
        message: "The event was deleted, but the playlist could not be removed from Spotify.",
      }, { status: 200, headers });
    }
    return new NextResponse(null, { status: 204, headers });
  } catch {
    console.error("Taal could not close an event.");
    return closureError(503, "events_unavailable", "Couldn’t delete the event. Try again.");
  }
}

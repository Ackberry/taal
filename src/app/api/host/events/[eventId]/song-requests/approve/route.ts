import { NextResponse } from "next/server";
import { getCurrentSession } from "@/lib/auth/session";
import { spotifyPlaylistFailures } from "@/lib/events/event-playlist-feedback";
import { EventPlaylistUnavailable, EventTracklistChanged } from "@/lib/events/host-event-playlist";
import {
  EventTracklistSyncRequired,
  HostSongRequestApproval,
  parseApprovalTrackIds,
  PlaylistAddInProgress,
  PlaylistCreationInProgress,
  SessionEndedAfterAdd,
  SongRequestsNotPending,
  TracklistChangedAfterAdd,
} from "@/lib/events/host-song-request-approval";
import { checkSameOrigin, getAppOrigin } from "@/lib/http/same-origin";
import { getSpotifyConfig, SpotifyPlaylistError } from "@/lib/spotify/client";
import { SpotifyConnectionError } from "@/lib/spotify/connections";
import { SpotifyPlaylistAddUncertain, SpotifyPlaylistDeadlineExceeded } from "@/lib/spotify/playlists";

export const runtime = "nodejs";

const headers = { "Cache-Control": "no-store" };

function approvalError(status: number, code: string, message: string, retryAfter?: number) {
  return NextResponse.json({ code, message }, {
    status,
    headers: retryAfter ? { ...headers, "Retry-After": String(retryAfter) } : headers,
  });
}

function seconds(count: number) {
  return count === 1 ? "1 second" : `${count} seconds`;
}

function failure(error: unknown) {
  if (error instanceof EventPlaylistUnavailable) return approvalError(404, "event_unavailable", "This event is unavailable.");
  if (error instanceof SongRequestsNotPending) {
    return approvalError(409, "tracks_not_pending", "Some selected tracks are no longer pending. Reload this page and try again.");
  }
  if (error instanceof EventTracklistSyncRequired) {
    return approvalError(409, "tracklist_sync_required", "Sync the linked playlist before approving song requests.");
  }
  if (error instanceof PlaylistCreationInProgress) {
    return approvalError(409, "playlist_creation_in_progress",
      "Taal is already creating this event’s playlist. Try again in a moment.", error.retryAfter);
  }
  if (error instanceof PlaylistAddInProgress) {
    return approvalError(409, "playlist_add_in_progress", error.unconfirmed
      ? `Taal is still waiting to see whether Spotify added the songs from the last try. Wait ${seconds(error.retryAfter)}, then try again.`
      : `Taal is already adding songs to this event’s playlist. Try again in ${seconds(error.retryAfter)}.`,
    error.retryAfter);
  }
  if (error instanceof EventTracklistChanged) {
    return approvalError(409, "tracklist_changed", "The linked playlist changed. Reload this page and try again.");
  }
  if (error instanceof TracklistChangedAfterAdd) {
    return approvalError(409, "tracklist_changed",
      "Spotify confirmed the selected songs are on the playlist, but the event’s playlist or tracklist changed meanwhile. Reload this page.");
  }
  if (error instanceof SpotifyPlaylistAddUncertain) {
    const wait = error.retryAfter ?? 60;
    return approvalError(503, "spotify_add_unconfirmed",
      `Taal couldn’t confirm whether Spotify added the songs. They stay pending. Wait ${seconds(wait)} before trying again, so Spotify has time to finish. A retry then skips songs already on the playlist.`,
      wait);
  }
  if (error instanceof SpotifyPlaylistDeadlineExceeded) {
    return approvalError(503, "playlist_read_too_slow",
      "Spotify didn’t return the whole playlist in time, so Taal added nothing. This happens with very large playlists, and trying again may not help. Link a smaller playlist to this event, or try again later if Spotify is slow.");
  }
  if (error instanceof SessionEndedAfterAdd) {
    return approvalError(401, "sign_in_required",
      "Your session ended after Taal sent the add to Spotify, so the selected songs may already be on the playlist. Sign in again and check the list before retrying.");
  }
  if (error instanceof SpotifyConnectionError) {
    if (error.code === "sign_in_required") return approvalError(401, error.code, "Sign in again to approve song requests.");
    if (error.code === "host_approval_required") {
      return approvalError(403, error.code, "Only approved hosts can manage event playlists.");
    }
  }
  if (error instanceof SpotifyPlaylistError) {
    const { status, message } = spotifyPlaylistFailures[error.code];
    return approvalError(status, error.code, message, error.retryAfter);
  }
  console.error("Taal could not approve song requests.");
  return approvalError(503, "events_unavailable", "Event playlists are temporarily unavailable. Try again.");
}

/** Approves selected pending tracks: links a playlist if none is linked, then adds the tracks not already on it. */
export async function POST(request: Request, { params }: RouteContext<"/api/host/events/[eventId]/song-requests/approve">) {
  const origin = checkSameOrigin(request);
  if (origin === "invalid") return approvalError(403, "invalid_origin", "This request couldn’t be verified.");
  if (origin === "unavailable") return failure(new SpotifyPlaylistError("spotify_unavailable"));

  try {
    const session = await getCurrentSession();
    if (!session) return approvalError(401, "sign_in_required", "Sign in again to approve song requests.");

    const contentType = request.headers.get("content-type")?.split(";")[0].trim().toLowerCase();
    if (contentType !== "application/json") {
      return approvalError(415, "invalid_content_type", "The request must use JSON.");
    }
    const body: unknown = await request.json().catch(() => null);
    const trackIds = body && typeof body === "object" && Object.keys(body).length === 1 && "trackIds" in body
      ? parseApprovalTrackIds(body.trackIds)
      : null;
    if (!trackIds) return approvalError(400, "invalid_input", "Select between 1 and 100 different pending tracks.");

    const { eventId } = await params;
    const appOrigin = getAppOrigin();
    const approval = new HostSongRequestApproval(appOrigin ? getSpotifyConfig(appOrigin) : null);
    const { playlist, created, added, alreadyPresent, remaining, retryAfter } = await approval.approve(eventId, session, trackIds);
    return NextResponse.json({ playlist, created, added, alreadyPresent, remaining, retryAfter }, {
      headers: retryAfter ? { ...headers, "Retry-After": String(retryAfter) } : headers,
    });
  } catch (error) {
    return failure(error);
  }
}

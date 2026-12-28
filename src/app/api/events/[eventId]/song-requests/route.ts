import { NextResponse } from "next/server";
import { getCurrentSession } from "@/lib/auth/session";
import { readConfirmedGuestEvent } from "@/lib/events/event-access";
import { GuestSongRequests } from "@/lib/events/guest-song-requests";
import { trackLookupRateLimitMessage } from "@/lib/events/guest-track-access";
import { requesterNameProblemMessages } from "@/lib/events/requester-name";
import { songRequestBurstMessage } from "@/lib/events/song-request-burst";
import { parseSongRequestInput, type SongRequestInputErrors } from "@/lib/events/song-request-input";
import { songRequestGuestLimit } from "@/lib/events/song-request-record";
import { checkSameOrigin } from "@/lib/http/same-origin";
import { SpotifyCatalogError } from "@/lib/spotify/app-token";
import { getSpotifyAppCredentials } from "@/lib/spotify/client";

export const runtime = "nodejs";

const headers = { "Cache-Control": "no-store" };

function requestError(
  status: number,
  code: string,
  message: string,
  extra?: { fields?: SongRequestInputErrors; headers?: Record<string, string> },
) {
  return NextResponse.json(
    { code, message, ...(extra?.fields && { fields: extra.fields }) },
    { status, headers: { ...headers, ...extra?.headers } },
  );
}

/** The saved request stands even if this read fails, so a failure here only withholds the details. */
async function eventForGuest(eventId: string, uid: string) {
  try {
    return await readConfirmedGuestEvent(eventId, uid);
  } catch {
    console.error("Taal could not read event details after a song request.");
    return null;
  }
}

export async function POST(request: Request, { params }: RouteContext<"/api/events/[eventId]/song-requests">) {
  const origin = checkSameOrigin(request);
  if (origin === "invalid") return requestError(403, "invalid_origin", "This request couldn’t be verified.");
  if (origin === "unavailable") return requestError(503, "song_requests_unavailable", "Song requests are unavailable.");

  try {
    const session = await getCurrentSession();
    if (!session) return requestError(401, "sign_in_required", "Sign in again to request a song.");

    const contentType = request.headers.get("content-type")?.split(";")[0].trim().toLowerCase();
    if (contentType !== "application/json") {
      return requestError(415, "invalid_content_type", "The request must use JSON.");
    }

    const input = parseSongRequestInput(await request.json().catch(() => null));
    if (!input || "fields" in input) {
      const message = input?.fields.name
        ? requesterNameProblemMessages[input.fields.name]
        : "Choose a song and enter your first name or a nickname.";
      return requestError(400, "invalid_input", message, { fields: input?.fields });
    }

    const { eventId } = await params;
    const result = await new GuestSongRequests(getSpotifyAppCredentials()).submit(eventId, session, input);
    switch (result.status) {
      case "created":
      case "existing": {
        // Read the details after the request is saved, with the event page's access rules.
        const event = await eventForGuest(eventId, session.uid);
        return NextResponse.json({ request: result.request, event }, {
          status: result.status === "created" ? 201 : 200, headers,
        });
      }
      case "track_unavailable":
        return requestError(404, result.status, "That song isn’t available on Spotify. Choose another song.");
      case "song_requests_closed":
        return requestError(409, result.status, "Song requests are closed for this event.");
      case "guest_limit_reached":
        return requestError(409, result.status,
          `You’ve reached the limit of ${songRequestGuestLimit} song requests for this event.`);
      case "event_unavailable":
        return requestError(404, result.status, "This event is unavailable.");
      case "confirmed_rsvp_required":
        return requestError(403, result.status, "Only guests with a confirmed RSVP can request songs.");
      case "burst_limited":
        return requestError(429, "rate_limited", songRequestBurstMessage(result.retryAfter), {
          headers: { "Retry-After": String(result.retryAfter) },
        });
      case "rate_limited":
        return requestError(429, result.status, trackLookupRateLimitMessage(result.retryAfter), {
          headers: { "Retry-After": String(result.retryAfter) },
        });
    }
  } catch (error) {
    if (error instanceof SpotifyCatalogError) {
      return requestError(503, error.code, "Spotify is unavailable right now. Try again.");
    }
    console.error("Taal could not record a song request.");
    return requestError(503, "song_requests_unavailable", "Couldn’t send your request. Try again.");
  }
}

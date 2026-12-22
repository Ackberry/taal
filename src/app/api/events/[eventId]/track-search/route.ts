import { NextResponse } from "next/server";
import { getCurrentSession } from "@/lib/auth/session";
import { trackLookupRateLimitMessage } from "@/lib/events/guest-track-access";
import { GuestTrackSearch } from "@/lib/events/guest-track-search";
import { SpotifyCatalogError } from "@/lib/spotify/app-token";
import { getSpotifyAppCredentials } from "@/lib/spotify/client";
import { parseTrackSearchQuery } from "@/lib/spotify/search";

export const runtime = "nodejs";

const headers = { "Cache-Control": "no-store" };

function searchError(status: number, code: string, message: string, extraHeaders?: Record<string, string>) {
  return NextResponse.json({ code, message }, { status, headers: { ...headers, ...extraHeaders } });
}

export async function GET(request: Request, { params }: RouteContext<"/api/events/[eventId]/track-search">) {
  try {
    const session = await getCurrentSession();
    if (!session) return searchError(401, "sign_in_required", "Sign in to search for songs.");

    const queries = new URL(request.url).searchParams.getAll("q");
    const query = queries.length === 1 ? parseTrackSearchQuery(queries[0]) : null;
    if (!query) {
      return searchError(400, "invalid_input", "Enter a song title or artist of up to 100 characters.");
    }

    const { eventId } = await params;
    const result = await new GuestTrackSearch(getSpotifyAppCredentials()).search(eventId, session.uid, query);
    switch (result.status) {
      case "found":
        return NextResponse.json({ tracks: result.tracks }, { headers });
      case "event_unavailable":
        return searchError(404, result.status, "This event is unavailable.");
      case "confirmed_rsvp_required":
        return searchError(403, result.status, "Only guests with a confirmed RSVP can search for songs.");
      case "rate_limited":
        return searchError(429, result.status, trackLookupRateLimitMessage(result.retryAfter), {
          "Retry-After": String(result.retryAfter),
        });
    }
  } catch (error) {
    if (error instanceof SpotifyCatalogError) {
      return searchError(503, error.code, "Spotify search is unavailable right now. Try again.");
    }
    console.error("Taal could not search Spotify for an event.");
    return searchError(503, "track_search_unavailable", "Song search is unavailable right now. Try again.");
  }
}

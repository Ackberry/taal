import { NextResponse } from "next/server";
import { getCurrentSession } from "@/lib/auth/session";
import { GuestTrackLink } from "@/lib/events/guest-track-link";
import { SpotifyCatalogError } from "@/lib/spotify/app-token";
import { getSpotifyAppCredentials } from "@/lib/spotify/client";
import { parseSpotifyTrackLink } from "@/lib/spotify/track-link";

export const runtime = "nodejs";

const headers = { "Cache-Control": "no-store" };

function linkError(status: number, code: string, message: string, extraHeaders?: Record<string, string>) {
  return NextResponse.json({ code, message }, { status, headers: { ...headers, ...extraHeaders } });
}

const invalidLinkMessages = {
  short_link: "Short spotify.link links can’t be read here. Open the link, then copy the open.spotify.com track link.",
  not_track: "That Spotify link isn’t a song. Paste a link to a single track.",
  invalid: "Paste a Spotify track link, such as https://open.spotify.com/track/….",
};

export async function GET(request: Request, { params }: RouteContext<"/api/events/[eventId]/track-link">) {
  try {
    const session = await getCurrentSession();
    if (!session) return linkError(401, "sign_in_required", "Sign in to find songs.");

    // The link is only parsed here. Taal never requests the pasted URL.
    const links = new URL(request.url).searchParams.getAll("url");
    const link = links.length === 1 ? parseSpotifyTrackLink(links[0]) : { status: "invalid" as const };
    if (link.status !== "track") return linkError(400, "invalid_track_link", invalidLinkMessages[link.status]);

    const { eventId } = await params;
    const result = await new GuestTrackLink(getSpotifyAppCredentials()).resolve(eventId, session.uid, link.id);
    switch (result.status) {
      case "found":
        return NextResponse.json({ track: result.track }, { headers });
      case "track_unavailable":
        return linkError(404, result.status, "That song isn’t available on Spotify. Try another link or search instead.");
      case "event_unavailable":
        return linkError(404, result.status, "This event is unavailable.");
      case "confirmed_rsvp_required":
        return linkError(403, result.status, "Only guests with a confirmed RSVP can find songs.");
      case "rate_limited":
        return linkError(429, result.status, "Too many song lookups. Wait a moment and try again.", {
          "Retry-After": String(result.retryAfter),
        });
    }
  } catch (error) {
    if (error instanceof SpotifyCatalogError) {
      return linkError(503, error.code, "Spotify is unavailable right now. Try again.");
    }
    console.error("Taal could not resolve a Spotify track link for an event.");
    return linkError(503, "track_search_unavailable", "Song search is unavailable right now. Try again.");
  }
}

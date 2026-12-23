import { NextResponse } from "next/server";
import { getCurrentSession } from "@/lib/auth/session";
import { HostSongRequestAvailability, parseSongRequestAvailability } from "@/lib/events/song-request-availability";
import { checkSameOrigin } from "@/lib/http/same-origin";

export const runtime = "nodejs";

const headers = { "Cache-Control": "private, no-store" };

function availabilityError(status: number, code: string, message: string) {
  return NextResponse.json({ code, message }, { status, headers });
}

export async function PUT(
  request: Request,
  { params }: RouteContext<"/api/host/events/[eventId]/song-requests/availability">,
) {
  const origin = checkSameOrigin(request);
  if (origin === "invalid") return availabilityError(403, "invalid_origin", "This request couldn’t be verified.");
  if (origin === "unavailable") return availabilityError(503, "song_requests_unavailable", "Song requests are unavailable.");

  try {
    const session = await getCurrentSession();
    if (!session) return availabilityError(401, "sign_in_required", "Sign in again to change song requests.");

    const contentType = request.headers.get("content-type")?.split(";")[0].trim().toLowerCase();
    if (contentType !== "application/json") {
      return availabilityError(415, "invalid_content_type", "The request must use JSON.");
    }

    const input = parseSongRequestAvailability(await request.json().catch(() => null));
    if (!input) {
      return availabilityError(400, "invalid_input", "Choose whether song requests are open, or send a closing time.");
    }

    const { eventId } = await params;
    const availability = await new HostSongRequestAvailability().update(eventId, session.uid, input);
    if (!availability) return availabilityError(404, "event_unavailable", "This event is unavailable.");
    if (availability === "invalid_closing_time") {
      return availabilityError(400, availability, "Choose a closing time in the future and within a year.");
    }
    return NextResponse.json(availability, { headers });
  } catch {
    console.error("Taal could not change song request availability for an event.");
    return availabilityError(503, "song_requests_unavailable", "Couldn’t change song requests. Try again.");
  }
}

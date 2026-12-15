import { NextResponse } from "next/server";
import { getCurrentSession } from "@/lib/auth/session";
import { featuredArtistLimit, featuredArtistNameLimit, parseEventListingUpdate } from "@/lib/events/event-listing-input";
import { HostEvents } from "@/lib/events/host-events";
import { checkSameOrigin } from "@/lib/http/same-origin";
import { startServerOperation } from "@/lib/http/server-operation";

export const runtime = "nodejs";

const headers = { "Cache-Control": "no-store" };

function listingError(status: number, code: string, message: string) {
  return NextResponse.json({ code, message }, { status, headers });
}

export async function PATCH(request: Request, { params }: RouteContext<"/api/host/events/[eventId]/listing">) {
  const unavailable = startServerOperation("host_event.listing.update");
  const origin = checkSameOrigin(request);
  if (origin === "invalid") return listingError(403, "invalid_origin", "This request couldn’t be verified.");
  if (origin === "unavailable") return unavailable("events_unavailable", "Event listing settings are unavailable.");

  try {
    const session = await getCurrentSession();
    if (!session) return listingError(401, "sign_in_required", "Sign in again to edit the event listing.");

    const contentType = request.headers.get("content-type")?.split(";")[0].trim().toLowerCase();
    if (contentType !== "application/json") {
      return listingError(415, "invalid_content_type", "The request must use JSON.");
    }

    const update = parseEventListingUpdate(await request.json().catch(() => null));
    if (!update) {
      return listingError(400, "invalid_input",
        `Send a listing visibility of true or false, or up to ${featuredArtistLimit} single-line artist names of ${featuredArtistNameLimit} characters each, without control or format characters.`);
    }

    const { eventId } = await params;
    const result = await new HostEvents().updateListing(eventId, session.uid, update);
    if (!result) return listingError(404, "event_unavailable", "This event is unavailable.");
    return NextResponse.json(result, { headers });
  } catch {
    return unavailable("events_unavailable", "Couldn’t save the event listing. Try again later.");
  }
}

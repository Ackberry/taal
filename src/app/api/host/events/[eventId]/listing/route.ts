import { NextResponse } from "next/server";
import { getCurrentSession } from "@/lib/auth/session";
import { HostEvents } from "@/lib/events/host-events";
import { checkSameOrigin } from "@/lib/http/same-origin";

export const runtime = "nodejs";

const headers = { "Cache-Control": "no-store" };

function listingError(status: number, code: string, message: string) {
  return NextResponse.json({ code, message }, { status, headers });
}

export async function PATCH(request: Request, { params }: RouteContext<"/api/host/events/[eventId]/listing">) {
  const origin = checkSameOrigin(request);
  if (origin === "invalid") return listingError(403, "invalid_origin", "This request couldn’t be verified.");
  if (origin === "unavailable") return listingError(503, "events_unavailable", "Listing visibility is unavailable.");

  try {
    const session = await getCurrentSession();
    if (!session) return listingError(401, "sign_in_required", "Sign in again to change listing visibility.");

    const contentType = request.headers.get("content-type")?.split(";")[0].trim().toLowerCase();
    if (contentType !== "application/json") {
      return listingError(415, "invalid_content_type", "The request must use JSON.");
    }

    const body: unknown = await request.json().catch(() => null);
    if (!body || typeof body !== "object" || !("listed" in body) ||
      typeof body.listed !== "boolean" || Object.keys(body).length !== 1) {
      return listingError(400, "invalid_input", "Send a listing visibility of true or false.");
    }

    const { eventId } = await params;
    const result = await new HostEvents().setListingVisibility(eventId, session.uid, body.listed);
    if (!result) return listingError(404, "event_unavailable", "This event is unavailable.");
    return NextResponse.json(result, { headers });
  } catch {
    console.error("Taal could not update event listing visibility.");
    return listingError(503, "events_unavailable", "Couldn’t save listing visibility. Try again later.");
  }
}

import { NextResponse } from "next/server";
import { getCurrentSession } from "@/lib/auth/session";
import { HostTracklistSharing, TracklistSharingStale } from "@/lib/events/event-tracklist-sharing";
import { parseTracklistSharingChange } from "@/lib/events/tracklist-sharing-input";
import { checkSameOrigin } from "@/lib/http/same-origin";

export const runtime = "nodejs";

const headers = { "Cache-Control": "private, no-store" };

function sharingError(status: number, code: string, message: string) {
  return NextResponse.json({ code, message }, { status, headers });
}

export async function GET(_request: Request, { params }: RouteContext<"/api/host/events/[eventId]/tracklist-sharing">) {
  try {
    const session = await getCurrentSession();
    if (!session) return sharingError(401, "sign_in_required", "Sign in again to manage tracklist sharing.");

    const { eventId } = await params;
    const view = await new HostTracklistSharing().read(eventId, session.uid);
    if (!view) return sharingError(404, "event_unavailable", "This event is unavailable.");
    return NextResponse.json(view, { headers });
  } catch {
    console.error("Taal could not read tracklist sharing for an event.");
    return sharingError(503, "events_unavailable", "Tracklist sharing is unavailable right now. Try again.");
  }
}

export async function PUT(request: Request, { params }: RouteContext<"/api/host/events/[eventId]/tracklist-sharing">) {
  const origin = checkSameOrigin(request);
  if (origin === "invalid") return sharingError(403, "invalid_origin", "This request couldn’t be verified.");
  if (origin === "unavailable") return sharingError(503, "events_unavailable", "Tracklist sharing is unavailable.");

  try {
    const session = await getCurrentSession();
    if (!session) return sharingError(401, "sign_in_required", "Sign in again to manage tracklist sharing.");

    const contentType = request.headers.get("content-type")?.split(";")[0].trim().toLowerCase();
    if (contentType !== "application/json") {
      return sharingError(415, "invalid_content_type", "The request must use JSON.");
    }

    const input = parseTracklistSharingChange(await request.json().catch(() => null));
    if (!input) {
      return sharingError(400, "invalid_input", "Choose who can see the tracklist, and select at least one guest to share with selected guests.");
    }

    const { eventId } = await params;
    const result = await new HostTracklistSharing().update(eventId, session.uid, input);
    if (!result) return sharingError(404, "event_unavailable", "This event is unavailable.");
    return NextResponse.json(result, { headers });
  } catch (error) {
    if (error instanceof TracklistSharingStale) {
      return sharingError(409, "stale_selection", "Confirmed guests have changed. Reload the list and choose again.");
    }
    console.error("Taal could not update tracklist sharing for an event.");
    return sharingError(503, "events_unavailable", "Couldn’t save tracklist sharing. Try again later.");
  }
}

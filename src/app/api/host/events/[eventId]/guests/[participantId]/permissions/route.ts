import { NextResponse } from "next/server";
import { getCurrentSession } from "@/lib/auth/session";
import { parseEventGrantSelection } from "@/lib/events/event-grants";
import { HostGuestPermissions } from "@/lib/events/host-guest-permissions";
import { checkSameOrigin } from "@/lib/http/same-origin";

export const runtime = "nodejs";

const headers = { "Cache-Control": "no-store" };

type Context = RouteContext<"/api/host/events/[eventId]/guests/[participantId]/permissions">;

function permissionsError(status: number, code: string, message: string) {
  return NextResponse.json({ code, message }, { status, headers });
}

export async function GET(_request: Request, { params }: Context) {
  try {
    const session = await getCurrentSession();
    if (!session) return permissionsError(401, "sign_in_required", "Sign in again to view guest permissions.");

    const { eventId, participantId } = await params;
    const result = await new HostGuestPermissions().read(eventId, session.uid, participantId);
    switch (result) {
      case "event_unavailable":
        return permissionsError(404, result, "This event is unavailable.");
      case "guest_unavailable":
        return permissionsError(404, result, "This guest doesn’t have a confirmed RSVP.");
      default:
        return NextResponse.json(result, { headers });
    }
  } catch {
    console.error("Taal could not read guest permissions.");
    return permissionsError(503, "events_unavailable", "Couldn’t load guest permissions. Try again later.");
  }
}

export async function PUT(request: Request, { params }: Context) {
  const origin = checkSameOrigin(request);
  if (origin === "invalid") return permissionsError(403, "invalid_origin", "This request couldn’t be verified.");
  if (origin === "unavailable") return permissionsError(503, "events_unavailable", "Permission editing is unavailable.");

  try {
    const session = await getCurrentSession();
    if (!session) return permissionsError(401, "sign_in_required", "Sign in again to edit guest permissions.");

    const contentType = request.headers.get("content-type")?.split(";")[0].trim().toLowerCase();
    if (contentType !== "application/json") {
      return permissionsError(415, "invalid_content_type", "The request must use JSON.");
    }

    const grants = parseEventGrantSelection(await request.json().catch(() => null));
    if (!grants) return permissionsError(400, "invalid_input", "Choose permissions from the available options.");

    const { eventId, participantId } = await params;
    const result = await new HostGuestPermissions().update(eventId, session.uid, participantId, grants);
    switch (result) {
      case "event_unavailable":
        return permissionsError(404, result, "This event is unavailable.");
      case "guest_unavailable":
        return permissionsError(409, "stale_selection", "This guest no longer has a confirmed RSVP. Reload the guest list.");
      default:
        return NextResponse.json(result, { headers });
    }
  } catch {
    console.error("Taal could not update guest permissions.");
    return permissionsError(503, "events_unavailable", "Couldn’t save guest permissions. Try again later.");
  }
}

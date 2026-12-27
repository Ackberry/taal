import { NextResponse } from "next/server";
import { getCurrentSession } from "@/lib/auth/session";
import { HostEventClosure } from "@/lib/events/host-event-closure";
import { checkSameOrigin } from "@/lib/http/same-origin";

export const runtime = "nodejs";

const headers = { "Cache-Control": "no-store" };

function closureError(status: number, code: string, message: string) {
  return NextResponse.json({ code, message }, { status, headers });
}

export async function DELETE(request: Request, { params }: RouteContext<"/api/host/events/[eventId]">) {
  const origin = checkSameOrigin(request);
  if (origin === "invalid") return closureError(403, "invalid_origin", "This request couldn’t be verified.");
  if (origin === "unavailable") return closureError(503, "events_unavailable", "Event deletion is unavailable.");

  try {
    const session = await getCurrentSession();
    if (!session) return closureError(401, "sign_in_required", "Sign in again to delete the event.");

    const { eventId } = await params;
    if (!await new HostEventClosure().close(eventId, session.uid)) {
      return closureError(404, "event_unavailable", "This event is unavailable.");
    }
    return new NextResponse(null, { status: 204, headers });
  } catch {
    console.error("Taal could not close an event.");
    return closureError(503, "events_unavailable", "Couldn’t delete the event. Try again.");
  }
}

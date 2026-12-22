import { NextResponse } from "next/server";
import { getCurrentSession } from "@/lib/auth/session";
import { HostEventGuests } from "@/lib/events/host-event-guests";
import { checkSameOrigin } from "@/lib/http/same-origin";

export const runtime = "nodejs";

const headers = { "Cache-Control": "no-store" };

function guestError(status: number, code: string, message: string) {
  return NextResponse.json({ code, message }, { status, headers });
}

export async function DELETE(request: Request, { params }: RouteContext<"/api/host/events/[eventId]/guests/[participantId]">) {
  const origin = checkSameOrigin(request);
  if (origin === "invalid") return guestError(403, "invalid_origin", "This request couldn’t be verified.");
  if (origin === "unavailable") return guestError(503, "events_unavailable", "Guest removal is unavailable.");

  try {
    const session = await getCurrentSession();
    if (!session) return guestError(401, "sign_in_required", "Sign in again to remove a guest.");

    const { eventId, participantId } = await params;
    if (!/^[a-f0-9]{64}$/.test(participantId)) {
      return guestError(400, "invalid_input", "Select a guest to remove.");
    }

    const result = await new HostEventGuests().remove(eventId, session.uid, participantId);
    if (result === "event_unavailable") return guestError(404, result, "This event is unavailable.");
    if (result === "guest_unavailable") return guestError(404, result, "This guest is unavailable.");
    return NextResponse.json(result, { headers });
  } catch {
    console.error("Taal could not remove an event guest.");
    return guestError(503, "events_unavailable", "Couldn’t remove the guest. Try again later.");
  }
}

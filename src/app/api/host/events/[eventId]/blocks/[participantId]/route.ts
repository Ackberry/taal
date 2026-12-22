import { NextResponse } from "next/server";
import { getCurrentSession } from "@/lib/auth/session";
import { HostEventBlocks } from "@/lib/events/host-event-blocks";
import { checkSameOrigin } from "@/lib/http/same-origin";

export const runtime = "nodejs";

const headers = { "Cache-Control": "private, no-store" };

function clearError(status: number, code: string, message: string) {
  return NextResponse.json({ code, message }, { status, headers });
}

export async function DELETE(
  request: Request,
  { params }: RouteContext<"/api/host/events/[eventId]/blocks/[participantId]">,
) {
  const origin = checkSameOrigin(request);
  if (origin === "invalid") return clearError(403, "invalid_origin", "This request couldn’t be verified.");
  if (origin === "unavailable") return clearError(503, "events_unavailable", "Clearing blocks is unavailable.");

  try {
    const session = await getCurrentSession();
    if (!session) return clearError(401, "sign_in_required", "Sign in again to clear a block.");

    const { eventId, participantId } = await params;
    const result = await new HostEventBlocks().clear(eventId, session.uid, participantId);
    switch (result) {
      case "cleared":
        return new NextResponse(null, { status: 204, headers });
      case "event_unavailable":
        return clearError(404, result, "This event is unavailable.");
      case "block_unavailable":
        return clearError(404, result, "This account isn’t blocked from the event.");
    }
  } catch {
    console.error("Taal could not clear an event block.");
    return clearError(503, "events_unavailable", "Couldn’t clear the block. Try again later.");
  }
}

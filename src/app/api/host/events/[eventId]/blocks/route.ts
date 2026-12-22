import { NextResponse } from "next/server";
import { getCurrentSession } from "@/lib/auth/session";
import { HostEventBlocks } from "@/lib/events/host-event-blocks";

export const runtime = "nodejs";

const headers = { "Cache-Control": "private, no-store" };

function blocksError(status: number, code: string, message: string) {
  return NextResponse.json({ code, message }, { status, headers });
}

export async function GET(_request: Request, { params }: RouteContext<"/api/host/events/[eventId]/blocks">) {
  try {
    const session = await getCurrentSession();
    if (!session) return blocksError(401, "sign_in_required", "Sign in again to see blocked accounts.");

    const { eventId } = await params;
    const view = await new HostEventBlocks().list(eventId, session.uid);
    if (!view) return blocksError(404, "event_unavailable", "This event is unavailable.");
    return NextResponse.json(view, { headers });
  } catch {
    console.error("Taal could not list an event's blocked accounts.");
    return blocksError(503, "events_unavailable", "Blocked accounts are unavailable right now. Try again.");
  }
}

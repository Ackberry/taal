import { NextResponse } from "next/server";
import { getCurrentSession } from "@/lib/auth/session";
import { readSharedTracklist } from "@/lib/events/event-tracklist-sharing";

export const runtime = "nodejs";

const headers = { "Cache-Control": "private, no-store" };

function tracklistError(status: number, code: string, message: string) {
  return NextResponse.json({ code, message }, { status, headers });
}

export async function GET(_request: Request, { params }: RouteContext<"/api/events/[eventId]/tracklist">) {
  try {
    const session = await getCurrentSession();
    if (!session) return tracklistError(401, "sign_in_required", "Sign in to see the event tracklist.");

    const { eventId } = await params;
    const result = await readSharedTracklist(eventId, session.uid);
    switch (result.status) {
      case "shared":
        return NextResponse.json({ playlist: result.playlist, tracklist: result.tracklist }, { headers });
      case "event_unavailable":
        return tracklistError(404, result.status, "This event is unavailable.");
      case "confirmed_rsvp_required":
        return tracklistError(403, result.status, "Only guests with a confirmed RSVP can see the tracklist.");
      case "tracklist_not_shared":
        return tracklistError(403, result.status, "The host hasn’t shared the tracklist with you.");
    }
  } catch {
    console.error("Taal could not read a shared event tracklist.");
    return tracklistError(503, "tracklist_unavailable", "The tracklist is unavailable right now. Try again.");
  }
}

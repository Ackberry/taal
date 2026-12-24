import { NextResponse } from "next/server";
import { getCurrentSession } from "@/lib/auth/session";
import { TrackRequestCounts } from "@/lib/events/track-request-counts";

export const runtime = "nodejs";

const headers = { "Cache-Control": "private, no-store" };

function countError(status: number, code: string, message: string) {
  return NextResponse.json({ code, message }, { status, headers });
}

export async function GET(_request: Request, { params }: RouteContext<"/api/host/events/[eventId]/track-requests">) {
  try {
    const session = await getCurrentSession();
    if (!session) return countError(401, "sign_in_required", "Sign in again to see song request counts.");

    const { eventId } = await params;
    const counts = await new TrackRequestCounts().read(eventId, session.uid);
    if (!counts) return countError(404, "event_unavailable", "This event is unavailable.");
    return NextResponse.json(counts, { headers });
  } catch {
    console.error("Taal could not count song requests for an event.");
    return countError(503, "song_requests_unavailable", "Song request counts are unavailable right now. Try again.");
  }
}

import { NextResponse } from "next/server";
import { getCurrentSession } from "@/lib/auth/session";
import { HostSongRequests } from "@/lib/events/host-song-requests";

export const runtime = "nodejs";

const headers = { "Cache-Control": "private, no-store" };

function reviewError(status: number, code: string, message: string) {
  return NextResponse.json({ code, message }, { status, headers });
}

export async function GET(_request: Request, { params }: RouteContext<"/api/host/events/[eventId]/song-requests/review">) {
  try {
    const session = await getCurrentSession();
    if (!session) return reviewError(401, "sign_in_required", "Sign in again to review song requests.");

    const { eventId } = await params;
    const review = await new HostSongRequests().review(eventId, session.uid);
    if (!review) return reviewError(404, "event_unavailable", "This event is unavailable.");
    return NextResponse.json(review, { headers });
  } catch {
    console.error("Taal could not read the song request review list.");
    return reviewError(503, "song_requests_unavailable", "Song requests are unavailable right now. Try again.");
  }
}

import { NextResponse } from "next/server";
import { getCurrentSession } from "@/lib/auth/session";
import { HostSongRequests } from "@/lib/events/host-song-requests";

export const runtime = "nodejs";

const headers = { "Cache-Control": "private, no-store" };

function listError(status: number, code: string, message: string) {
  return NextResponse.json({ code, message }, { status, headers });
}

export async function GET(_request: Request, { params }: RouteContext<"/api/host/events/[eventId]/song-requests">) {
  try {
    const session = await getCurrentSession();
    if (!session) return listError(401, "sign_in_required", "Sign in again to see song requests.");

    const { eventId } = await params;
    const requests = await new HostSongRequests().list(eventId, session.uid);
    if (!requests) return listError(404, "event_unavailable", "This event is unavailable.");
    return NextResponse.json({ requests }, { headers });
  } catch {
    console.error("Taal could not list song requests for an event.");
    return listError(503, "song_requests_unavailable", "Song requests are unavailable right now. Try again.");
  }
}

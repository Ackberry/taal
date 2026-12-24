import { NextResponse } from "next/server";
import { getCurrentSession } from "@/lib/auth/session";
import { HostSongRequests } from "@/lib/events/host-song-requests";
import { checkSameOrigin } from "@/lib/http/same-origin";

export const runtime = "nodejs";

const headers = { "Cache-Control": "private, no-store" };

function removalError(status: number, code: string, message: string) {
  return NextResponse.json({ code, message }, { status, headers });
}

export async function DELETE(
  request: Request,
  { params }: RouteContext<"/api/host/events/[eventId]/song-requests/[requestId]">,
) {
  const origin = checkSameOrigin(request);
  if (origin === "invalid") return removalError(403, "invalid_origin", "This request couldn’t be verified.");
  if (origin === "unavailable") {
    return removalError(503, "song_requests_unavailable", "Removing song requests is unavailable.");
  }

  try {
    const session = await getCurrentSession();
    if (!session) return removalError(401, "sign_in_required", "Sign in again to remove a song request.");

    const { eventId, requestId } = await params;
    const version = new URL(request.url).searchParams.get("version") ?? "";
    const result = await new HostSongRequests().remove(eventId, session.uid, requestId, version);
    switch (result) {
      case "removed":
        return new NextResponse(null, { status: 204, headers });
      case "event_unavailable":
        return removalError(404, result, "This event is unavailable.");
      case "invalid_input":
        return removalError(400, result, "Reload the page and try again.");
      case "request_changed":
        return removalError(409, result, "This song was requested again. Review the new request and try again.");
    }
  } catch {
    console.error("Taal could not remove a song request.");
    return removalError(503, "song_requests_unavailable", "Couldn’t remove the song request. Try again later.");
  }
}

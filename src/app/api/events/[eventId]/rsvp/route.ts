import { NextResponse } from "next/server";
import { getCurrentSession } from "@/lib/auth/session";
import { GuestRsvp } from "@/lib/events/guest-rsvp";
import { rsvpFailureLog } from "@/lib/events/rsvp-failure-log";
import { checkSameOrigin } from "@/lib/http/same-origin";

export const runtime = "nodejs";

const headers = { "Cache-Control": "no-store" };

function rsvpError(status: number, code: string, message: string) {
  return NextResponse.json({ code, message }, { status, headers });
}

async function writeRsvp(
  request: Request,
  { params }: RouteContext<"/api/events/[eventId]/rsvp">,
  action: "submit" | "cancel",
) {
  const origin = checkSameOrigin(request);
  if (origin === "invalid") return rsvpError(403, "invalid_origin", "This request couldn’t be verified.");
  if (origin === "unavailable") return rsvpError(503, "rsvp_unavailable", "RSVP is unavailable.");

  try {
    const session = await getCurrentSession();
    if (!session) return rsvpError(401, "sign_in_required",
      action === "cancel" ? "Sign in to cancel your RSVP." : "Sign in to RSVP.");

    const { eventId } = await params;
    const rsvp = new GuestRsvp();
    if (action === "cancel") {
      if (!(await rsvp.cancel(eventId, session.uid))) {
        return rsvpError(404, "event_unavailable", "This event is unavailable.");
      }
      return new NextResponse(null, { status: 204, headers });
    }

    const rsvpStatus = await rsvp.submit(eventId, session.uid);
    if (!rsvpStatus) return rsvpError(404, "event_unavailable", "This event is unavailable.");

    return NextResponse.json({ rsvpStatus }, { headers });
  } catch (error) {
    console.error(rsvpFailureLog(action, error));
    return rsvpError(503, "rsvp_unavailable", "RSVP is unavailable right now.");
  }
}

export function POST(request: Request, context: RouteContext<"/api/events/[eventId]/rsvp">) {
  return writeRsvp(request, context, "submit");
}

export function DELETE(request: Request, context: RouteContext<"/api/events/[eventId]/rsvp">) {
  return writeRsvp(request, context, "cancel");
}

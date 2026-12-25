import { NextResponse } from "next/server";
import { getCurrentSession } from "@/lib/auth/session";
import { HostEventGuests } from "@/lib/events/host-event-guests";
import { parseGuestSignIn } from "@/lib/events/host-guest-input";
import { checkSameOrigin } from "@/lib/http/same-origin";

export const runtime = "nodejs";

const headers = { "Cache-Control": "no-store" };

function guestError(status: number, code: string, message: string, extraHeaders?: Record<string, string>) {
  return NextResponse.json({ code, message }, { status, headers: { ...headers, ...extraHeaders } });
}

function lookupLimitMessage(retryAfter: number) {
  const minutes = Math.ceil(retryAfter / 60);
  return `Too many guest lookups. Try again in ${minutes} ${minutes === 1 ? "minute" : "minutes"}.`;
}

export async function POST(request: Request, { params }: RouteContext<"/api/host/events/[eventId]/guests">) {
  const origin = checkSameOrigin(request);
  if (origin === "invalid") return guestError(403, "invalid_origin", "This request couldn’t be verified.");
  if (origin === "unavailable") return guestError(503, "events_unavailable", "Guest confirmation is unavailable.");

  try {
    const session = await getCurrentSession();
    if (!session) return guestError(401, "sign_in_required", "Sign in again to add a guest.");

    const contentType = request.headers.get("content-type")?.split(";")[0].trim().toLowerCase();
    if (contentType !== "application/json") {
      return guestError(415, "invalid_content_type", "The request must use JSON.");
    }

    const input = parseGuestSignIn(await request.json().catch(() => null));
    if (!input) return guestError(400, "invalid_input", "Enter the guest’s sign-in email or U.S. phone number.");

    const { eventId } = await params;
    const result = await new HostEventGuests().confirm(eventId, session.uid, input);
    if (typeof result === "object") {
      return guestError(429, result.status, lookupLimitMessage(result.retryAfter), {
        "Retry-After": String(result.retryAfter),
      });
    }
    switch (result) {
      case "event_unavailable":
        return guestError(404, result, "This event is unavailable.");
      case "guest_unavailable":
        return guestError(404, result, "This sign-in email or phone number can’t be added to the event.");
      case "capacity_reached":
        return guestError(409, result, "Save a higher event capacity before adding this guest.");
      case "confirmed":
        return NextResponse.json({ rsvpStatus: result }, { headers });
    }
  } catch {
    console.error("Taal could not confirm an event guest.");
    return guestError(503, "events_unavailable", "Couldn’t add the guest. Try again later.");
  }
}

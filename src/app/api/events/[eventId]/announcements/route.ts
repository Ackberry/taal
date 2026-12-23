import { NextResponse } from "next/server";
import { getCurrentSession } from "@/lib/auth/session";
import { parseEventAnnouncement, eventAnnouncementMaxLength } from "@/lib/events/event-announcement-input";
import { EventAnnouncements } from "@/lib/events/event-announcements";
import { checkSameOrigin } from "@/lib/http/same-origin";

export const runtime = "nodejs";

const headers = { "Cache-Control": "no-store" };
type Context = RouteContext<"/api/events/[eventId]/announcements">;

function announcementError(status: number, code: string, message: string) {
  return NextResponse.json({ code, message }, { status, headers });
}

function eventUnavailable() {
  return announcementError(404, "event_unavailable", "This event is unavailable.");
}

export async function GET(_request: Request, { params }: Context) {
  try {
    const session = await getCurrentSession();
    if (!session) return announcementError(401, "sign_in_required", "Sign in to read event announcements.");

    const { eventId } = await params;
    const result = await new EventAnnouncements().read(eventId, session.uid);
    switch (result.status) {
      case "allowed":
        return NextResponse.json({
          announcements: result.announcements,
          truncated: result.truncated,
          canPublish: result.canPublish,
        }, { headers });
      case "event_unavailable":
        return eventUnavailable();
      case "confirmed_rsvp_required":
        return announcementError(403, result.status, "Only guests with a confirmed RSVP can read event announcements.");
    }
  } catch {
    console.error("Taal could not read event announcements.");
    return announcementError(503, "announcements_unavailable", "Couldn’t load announcements. Try again later.");
  }
}

export async function POST(request: Request, { params }: Context) {
  const origin = checkSameOrigin(request);
  if (origin === "invalid") return announcementError(403, "invalid_origin", "This request couldn’t be verified.");
  if (origin === "unavailable") return announcementError(503, "announcements_unavailable", "Publishing is unavailable.");

  try {
    const session = await getCurrentSession();
    if (!session) return announcementError(401, "sign_in_required", "Sign in again to publish an announcement.");

    const contentType = request.headers.get("content-type")?.split(";")[0].trim().toLowerCase();
    if (contentType !== "application/json") {
      return announcementError(415, "invalid_content_type", "The request must use JSON.");
    }

    const text = parseEventAnnouncement(await request.json().catch(() => null));
    if (text === null) {
      return announcementError(400, "invalid_input", `Enter an announcement up to ${eventAnnouncementMaxLength} characters.`);
    }

    const { eventId } = await params;
    const result = await new EventAnnouncements().publish(eventId, session.uid, text);
    switch (result.status) {
      case "published":
        return NextResponse.json(result.announcement, { status: 201, headers });
      case "event_unavailable":
        return eventUnavailable();
      case "confirmed_rsvp_required":
        return announcementError(403, result.status, "Only guests with a confirmed RSVP can use the announcement board.");
      case "posting_not_allowed":
        return announcementError(403, result.status, "You don’t have permission to publish announcements for this event.");
    }
  } catch {
    console.error("Taal could not publish an event announcement.");
    return announcementError(503, "announcements_unavailable", "Couldn’t publish the announcement. Try again later.");
  }
}

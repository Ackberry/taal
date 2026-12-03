import { NextResponse } from "next/server";
import { getCurrentSession } from "@/lib/auth/session";
import { HostProfiles } from "@/lib/events/host-profiles";
import { parseProfileAnnouncement, profileAnnouncementMaxLength } from "@/lib/events/profile-announcement-input";
import { checkSameOrigin } from "@/lib/http/same-origin";

export const runtime = "nodejs";

const headers = { "Cache-Control": "no-store" };
type Context = RouteContext<"/api/hosts/[profileId]/announcements">;

function announcementError(status: number, code: string, message: string) {
  return NextResponse.json({ code, message }, { status, headers });
}

export async function GET(_request: Request, { params }: Context) {
  try {
    const session = await getCurrentSession();
    if (!session) return announcementError(401, "sign_in_required", "Sign in to read announcements.");

    const { profileId } = await params;
    const announcements = await new HostProfiles().readAnnouncements(profileId, session);
    if (!announcements) return announcementError(404, "profile_unavailable", "This host profile is unavailable.");

    return NextResponse.json({ announcements }, { headers });
  } catch {
    console.error("Taal could not read host profile announcements.");
    return announcementError(503, "announcements_unavailable", "Couldn’t load announcements. Try again later.");
  }
}

export async function POST(request: Request, { params }: Context) {
  const origin = checkSameOrigin(request);
  if (origin === "invalid") return announcementError(403, "invalid_origin", "This request couldn’t be verified.");
  if (origin === "unavailable") {
    return announcementError(503, "announcements_unavailable", "Publishing is unavailable.");
  }

  try {
    const session = await getCurrentSession();
    if (!session) return announcementError(401, "sign_in_required", "Sign in again to publish an announcement.");

    const contentType = request.headers.get("content-type")?.split(";")[0].trim().toLowerCase();
    if (contentType !== "application/json") {
      return announcementError(415, "invalid_content_type", "The request must use JSON.");
    }

    const text = parseProfileAnnouncement(await request.json().catch(() => null));
    if (text === null) {
      return announcementError(400, "invalid_input", `Enter an announcement up to ${profileAnnouncementMaxLength} characters.`);
    }

    const { profileId } = await params;
    const announcement = await new HostProfiles().publishAnnouncement(profileId, session.uid, text);
    if (!announcement) return announcementError(404, "profile_unavailable", "This profile is unavailable for publishing.");

    return NextResponse.json(announcement, { status: 201, headers });
  } catch {
    console.error("Taal could not publish a host profile announcement.");
    return announcementError(503, "announcements_unavailable", "Couldn’t publish the announcement. Try again later.");
  }
}

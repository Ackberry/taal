import { NextResponse } from "next/server";
import { getCurrentSession } from "@/lib/auth/session";
import { hostDisplayNameMaxLength, parseHostDisplayName } from "@/lib/events/host-profile-input";
import { HostProfiles } from "@/lib/events/host-profiles";
import { checkSameOrigin } from "@/lib/http/same-origin";

export const runtime = "nodejs";

const headers = { "Cache-Control": "no-store" };

function profileError(status: number, code: string, message: string) {
  return NextResponse.json({ code, message }, { status, headers });
}

export async function PATCH(request: Request) {
  const origin = checkSameOrigin(request);
  if (origin === "invalid") return profileError(403, "invalid_origin", "This request couldn’t be verified.");
  if (origin === "unavailable") return profileError(503, "profile_unavailable", "Profile editing is unavailable.");

  try {
    const session = await getCurrentSession();
    if (!session) return profileError(401, "sign_in_required", "Sign in again to edit your profile.");

    const contentType = request.headers.get("content-type")?.split(";")[0].trim().toLowerCase();
    if (contentType !== "application/json") {
      return profileError(415, "invalid_content_type", "The request must use JSON.");
    }

    const displayName = parseHostDisplayName(await request.json().catch(() => null));
    if (displayName === null) {
      return profileError(400, "invalid_input", `Enter a display name on one line, up to ${hostDisplayNameMaxLength} characters.`);
    }

    const profile = await new HostProfiles().updateDisplayName(session.uid, displayName);
    if (!profile) return profileError(403, "host_approval_required", "Host approval is required to edit a profile.");
    return NextResponse.json(profile, { headers });
  } catch {
    console.error("Taal could not update the host display name.");
    return profileError(503, "profile_unavailable", "Couldn’t save your display name. Try again later.");
  }
}

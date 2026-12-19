import { NextResponse } from "next/server";
import { getCurrentSession } from "@/lib/auth/session";
import { isHostInvitationId, normalizeHostInviteEmail } from "@/lib/events/host-invitation-input";
import { isHostInvitationIssuanceEnabled } from "@/lib/events/host-invitation-rollout";
import { HostInvitations, isProjectOwner } from "@/lib/events/host-invitations";
import { checkSameOrigin } from "@/lib/http/same-origin";

export const runtime = "nodejs";

const headers = { "Cache-Control": "private, no-store" };

function failure(status: number, code: string, message: string) {
  return NextResponse.json({ code, message }, { status, headers });
}

async function manageInvitation(request: Request) {
  const origin = checkSameOrigin(request);
  if (origin === "invalid") return failure(403, "invalid_origin", "This request couldn’t be verified.");
  if (origin === "unavailable") return failure(503, "invitations_unavailable", "Host invitations are unavailable.");

  try {
    const session = await getCurrentSession();
    if (!session) return failure(401, "sign_in_required", "Sign in to manage host invitations.");
    const unavailable = () => failure(404, "invitation_unavailable", "This host invitation is unavailable.");
    if (!isProjectOwner(session.uid)) return unavailable();
    if (request.method === "POST" && !isHostInvitationIssuanceEnabled()) {
      return failure(503, "invitation_issuance_disabled", "Sending host invitations is not enabled.");
    }

    const contentType = request.headers.get("content-type")?.split(";")[0].trim().toLowerCase();
    if (contentType !== "application/json") return failure(415, "invalid_content_type", "The request must use JSON.");
    const body: unknown = await request.json().catch(() => null);
    const invitations = new HostInvitations();

    if (request.method === "PATCH") {
      const id = body && typeof body === "object" && "id" in body ? body.id : null;
      if (!isHostInvitationId(id)) return failure(400, "invalid_input", "Choose a host invitation.");
      return await invitations.revoke(session.uid, id)
        ? new NextResponse(null, { status: 204, headers })
        : unavailable();
    }

    const email = normalizeHostInviteEmail(body && typeof body === "object" && "email" in body ? body.email : null);
    if (!email) return failure(400, "invalid_input", "Enter the recipient’s email address.");
    const result = await invitations.issue(session.uid, email);
    if (!result) return unavailable();
    return NextResponse.json(result.invitation, { headers, status: result.created ? 201 : 200 });
  } catch {
    console.error("Taal could not manage a host invitation.");
    return failure(503, "invitations_unavailable", "Host invitations are unavailable right now.");
  }
}

export { manageInvitation as PATCH, manageInvitation as POST };

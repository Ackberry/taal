import { NextResponse } from "next/server";
import { getCurrentSession } from "@/lib/auth/session";
import { HostActivation } from "@/lib/events/host-activation";
import { checkSameOrigin } from "@/lib/http/same-origin";

export const runtime = "nodejs";

const headers = { "Cache-Control": "private, no-store" };

function failure(status: number, code: string, message: string) {
  return NextResponse.json({ code, message }, { status, headers });
}

export async function POST(request: Request) {
  const origin = checkSameOrigin(request);
  if (origin === "invalid") return failure(403, "invalid_origin", "This request couldn’t be verified.");
  if (origin === "unavailable") return failure(503, "activation_unavailable", "Host activation is unavailable.");

  try {
    const session = await getCurrentSession();
    if (!session) return failure(401, "sign_in_required", "Sign in with the invited Google account.");
    const contentType = request.headers.get("content-type")?.split(";")[0].trim().toLowerCase();
    if (contentType !== "application/json") return failure(415, "invalid_content_type", "The request must use JSON.");
    const body: unknown = await request.json().catch(() => null);
    if (!body || typeof body !== "object" || !("invite" in body) || typeof body.invite !== "string") {
      return failure(400, "invalid_input", "A host invitation is required.");
    }

    if (!await new HostActivation().accept(body.invite, session)) {
      return failure(404, "invitation_unavailable", "This host invitation is unavailable.");
    }
    return new NextResponse(null, { status: 204, headers });
  } catch {
    console.error("Taal could not accept a host invitation.");
    return failure(503, "activation_unavailable", "Host activation is unavailable right now.");
  }
}

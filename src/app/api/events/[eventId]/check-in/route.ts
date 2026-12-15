import { NextResponse } from "next/server";
import QRCode from "qrcode";
import { getCurrentSession } from "@/lib/auth/session";
import { EventCheckIn, entryPassPattern, participantIdPattern } from "@/lib/events/event-check-in";
import { checkSameOrigin } from "@/lib/http/same-origin";

export const runtime = "nodejs";

const headers = { "Cache-Control": "private, no-store" };

function error(status: number, code: string, message: string) {
  return NextResponse.json({ code, message }, { status, headers });
}

async function checkInRequest(request: Request, { params }: RouteContext<"/api/events/[eventId]/check-in">) {
  const origin = checkSameOrigin(request);
  if (origin === "invalid") return error(403, "invalid_origin", "This request couldn’t be verified.");
  if (origin === "unavailable") return error(503, "check_in_unavailable", "Check-in is unavailable.");

  try {
    const session = await getCurrentSession();
    if (!session) return error(401, "sign_in_required", "Sign in to use check-in.");

    const contentType = request.headers.get("content-type")?.split(";")[0].trim().toLowerCase();
    if (contentType !== "application/json") return error(415, "invalid_content_type", "The request must use JSON.");

    const body: unknown = await request.json().catch(() => null);
    if (!body || typeof body !== "object") return error(400, "invalid_input", "Check the request and try again.");

    const checkIn = new EventCheckIn();
    const { eventId } = await params;
    const unavailable = () => error(404, "check_in_not_found", "This check-in is unavailable.");

    if (request.method === "PATCH") {
      if (!("participantId" in body) || typeof body.participantId !== "string" ||
          !participantIdPattern.test(body.participantId) || !("allowed" in body) || typeof body.allowed !== "boolean") {
        return error(400, "invalid_input", "Choose a confirmed guest and a check-in permission.");
      }
      return await checkIn.setPermission(eventId, session.uid, body.participantId, body.allowed)
        ? new NextResponse(null, { status: 204, headers })
        : unavailable();
    }

    if ("action" in body && body.action === "pass") {
      const token = await checkIn.issuePass(eventId, session.uid);
      if (!token) return unavailable();
      const qrImage = await QRCode.toDataURL(token, { width: 240, errorCorrectionLevel: "M" });
      return NextResponse.json({ token, qrImage }, { headers });
    }

    if (!("token" in body) || typeof body.token !== "string" || !entryPassPattern.test(body.token)) {
      return error(400, "invalid_input", "Use a valid entry pass.");
    }
    const status = await checkIn.scan(eventId, session.uid, body.token);
    return status ? NextResponse.json({ status }, { headers }) : unavailable();
  } catch {
    console.error("Taal could not complete a check-in request.");
    return error(503, "check_in_unavailable", "Check-in is unavailable right now.");
  }
}

export { checkInRequest as PATCH, checkInRequest as POST };

import { NextResponse } from "next/server";
import { parseContactEmail } from "@/lib/auth/contact-email-input";
import { GuestContacts } from "@/lib/auth/guest-contacts";
import { getCurrentSession } from "@/lib/auth/session";
import { checkSameOrigin } from "@/lib/http/same-origin";

export const runtime = "nodejs";

const headers = { "Cache-Control": "no-store" };

function contactEmailError(status: number, code: string, message: string) {
  return NextResponse.json({ code, message }, { status, headers });
}

export async function PATCH(request: Request) {
  const origin = checkSameOrigin(request);
  if (origin === "invalid") return contactEmailError(403, "invalid_origin", "This request couldn’t be verified.");
  if (origin === "unavailable") return contactEmailError(503, "contact_email_unavailable", "Contact email editing is unavailable.");

  try {
    const session = await getCurrentSession();
    if (!session) return contactEmailError(401, "sign_in_required", "Sign in to edit your contact email.");
    if (session.signInProvider !== "phone") {
      return contactEmailError(403, "sms_sign_in_required", "Sign in by SMS to edit your contact email.");
    }

    const contentType = request.headers.get("content-type")?.split(";")[0].trim().toLowerCase();
    if (contentType !== "application/json") {
      return contactEmailError(415, "invalid_content_type", "The request must use JSON.");
    }

    const contactEmail = parseContactEmail(await request.json().catch(() => null));
    if (contactEmail === null) return contactEmailError(400, "invalid_input", "Enter a valid email address.");

    await new GuestContacts().saveEmail(session.uid, contactEmail);
    return NextResponse.json({ contactEmail }, { headers });
  } catch {
    console.error("Taal could not save the guest contact email.");
    return contactEmailError(503, "contact_email_unavailable", "Couldn’t save your contact email. Try again later.");
  }
}

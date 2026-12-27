import { createHash } from "node:crypto";
import { Resend } from "resend";

export function createResendSender({ apiKey, senderEmail }) {
  const resend = new Resend(apiKey);

  return async function sendEmail({ deliveryId, email, subject, textContent }) {
    // A delivery ID survives task retries. Hash it to keep the header short and opaque.
    const idempotencyKey = createHash("sha256").update(deliveryId).digest("hex");
    let response;
    try {
      response = await resend.emails.send({
        from: `Taal <${senderEmail}>`,
        to: [email],
        subject,
        text: textContent,
      }, { idempotencyKey, signal: globalThis.AbortSignal.timeout(10_000) });
    } catch {
      return "unknown";
    }

    const { data, error } = response;
    if (!error) return typeof data?.id === "string" && data.id ? "sent" : "unknown";
    if (error.name === "daily_quota_exceeded") return "daily_quota";
    if (error.name === "monthly_quota_exceeded") return "monthly_quota";
    if (error.statusCode === 429) return "retry";
    if (error.statusCode === 401 || error.statusCode === 403) return "unauthorized";

    // Request timeouts and idempotency conflicts can mean an earlier request was accepted.
    const status = error.statusCode;
    if (status >= 400 && status < 500 && status !== 408 && status !== 409) return "rejected";
    return "unknown";
  };
}

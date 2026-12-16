const brevoEmailUrl = "https://api.brevo.com/v3/smtp/email";

export function createBrevoSender({ apiKey, senderEmail }) {
  return async function sendEmail({ email, subject, textContent }) {
    let response;
    try {
      response = await globalThis.fetch(brevoEmailUrl, {
        method: "POST",
        headers: { "api-key": apiKey, "content-type": "application/json" },
        body: JSON.stringify({ sender: { email: senderEmail, name: "Taal" }, to: [{ email }], subject, textContent }),
        signal: globalThis.AbortSignal.timeout(10_000),
      });
    } catch {
      return "unknown";
    }

    if (response.ok) return "sent";
    const body = await response.json().catch(() => null);
    if (response.status === 402 || body?.code === "not_enough_credits") return "quota";
    if (response.status === 429) return "retry";
    return response.status >= 500 ? "unknown" : "rejected";
  };
}

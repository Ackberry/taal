import assert from "node:assert/strict";
import test from "node:test";
import { URL } from "node:url";
import { createResendSender } from "./resend.js";

const sendEmail = createResendSender({ apiKey: "test-key", senderEmail: "updates@example.com" });
const message = {
  deliveryId: "batch-1-participant-2",
  email: "guest@example.com",
  subject: "Taal · Event details changed",
  textContent: "Open the event in Taal.",
};

test("sends a plain-text email with a stable key for each delivery", async (t) => {
  const fetch = t.mock.method(globalThis, "fetch", async () => globalThis.Response.json({ id: "email-1" }));

  assert.equal(await sendEmail(message), "sent");
  assert.equal(await sendEmail(message), "sent");
  assert.equal(await sendEmail({ ...message, deliveryId: "batch-1-participant-3" }), "sent");

  const [[url, request], [, repeat], [, otherDelivery]] = fetch.mock.calls.map(({ arguments: args }) => args);
  assert.equal(new URL(url).pathname, "/emails");
  assert.equal(request.method, "POST");
  assert.equal(request.headers.get("Authorization"), "Bearer test-key");
  assert.deepEqual(JSON.parse(request.body), {
    from: "Taal <updates@example.com>",
    to: ["guest@example.com"],
    subject: message.subject,
    text: message.textContent,
  });
  assert.ok(request.signal instanceof globalThis.AbortSignal);
  const key = request.headers.get("Idempotency-Key");
  assert.match(key, /^[a-f0-9]{64}$/);
  assert.equal(repeat.headers.get("Idempotency-Key"), key);
  assert.notEqual(otherDelivery.headers.get("Idempotency-Key"), key);
});

test("classifies provider errors without retrying inside the adapter", async (t) => {
  const cases = [
    [429, "rate_limit_exceeded", "retry"],
    [429, "daily_quota_exceeded", "daily_quota"],
    [429, "monthly_quota_exceeded", "monthly_quota"],
    [401, "validation_error", "unauthorized"],
    [403, "validation_error", "unauthorized"],
    [422, "invalid_parameter", "rejected"],
    [408, "application_error", "unknown"],
    [409, "concurrent_idempotent_requests", "unknown"],
    [409, "invalid_idempotent_request", "unknown"],
    [500, "application_error", "unknown"],
    [503, "service_unavailable", "unknown"],
  ];
  for (const [status, name, expected] of cases) {
    await t.test(`${status} ${name} → ${expected}`, async (st) => {
      const fetch = st.mock.method(globalThis, "fetch", async () =>
        globalThis.Response.json({ name, statusCode: status, message: "Test provider error" }, { status }));
      assert.equal(await sendEmail(message), expected);
      assert.equal(fetch.mock.callCount(), 1);
    });
  }
});

test("keeps transport failures and unconfirmed successes unknown", async (t) => {
  const cases = {
    "lost connection": () => { throw new TypeError("Connection closed"); },
    "request timeout": () => { throw new globalThis.DOMException("Timed out", "TimeoutError"); },
    "malformed success": () => new globalThis.Response("not JSON"),
    "missing message ID": () => globalThis.Response.json({}),
  };
  for (const [name, respond] of Object.entries(cases)) {
    await t.test(name, async (st) => {
      st.mock.method(globalThis, "fetch", async () => respond());
      assert.equal(await sendEmail(message), "unknown");
    });
  }
});

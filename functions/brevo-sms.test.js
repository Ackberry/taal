import assert from "node:assert/strict";
import test from "node:test";
import { createBrevoSmsSender } from "./brevo-sms.js";

function stubFetch(t, respond) {
  const requests = [];
  t.mock.method(globalThis, "fetch", async (url, init) => {
    requests.push({ url, init });
    return respond();
  });
  return requests;
}

const sendSms = createBrevoSmsSender({ apiKey: "test-key", sender: "Taal" });
const message = { phoneNumber: "+12015550123", content: "Taal: test" };
const response = (status, body) => new globalThis.Response(body === undefined ? null : JSON.stringify(body), { status });

test("sends a transactional text to the number without its plus sign", async (t) => {
  const requests = stubFetch(t, () => response(201, { messageId: 1 }));
  assert.equal(await sendSms(message), "sent");
  const [{ url, init }] = requests;
  assert.equal(url, "https://api.brevo.com/v3/transactionalSMS/send");
  assert.equal(init.method, "POST");
  assert.equal(init.headers["api-key"], "test-key");
  assert.deepEqual(JSON.parse(init.body), {
    sender: "Taal", recipient: "12015550123", content: "Taal: test", type: "transactional",
  });
});

test("maps Brevo failures to queue outcomes", async (t) => {
  const cases = [
    [() => response(402, { code: "not_enough_credits" }), "credits"],
    [() => response(400, { code: "not_enough_credits" }), "credits"],
    [() => response(401, { code: "unauthorized" }), "unauthorized"],
    [() => response(403, { code: "permission_denied" }), "unauthorized"],
    [() => response(429), "retry"],
    [() => response(500, { code: "internal" }), "unknown"],
    [() => response(400, { code: "invalid_parameter" }), "rejected"],
    [() => { throw new TypeError("network"); }, "unknown"],
  ];
  for (const [respond, outcome] of cases) {
    await t.test(outcome, async (st) => {
      stubFetch(st, respond);
      assert.equal(await sendSms(message), outcome);
    });
  }
});

test("enables Unicode only for content outside printable ASCII", async (t) => {
  const requests = stubFetch(t, () => response(201, { messageId: 1 }));
  await sendSms({ ...message, content: "Taal: Café night ✨" });
  assert.equal(JSON.parse(requests[0].init.body).unicodeEnabled, true);
});

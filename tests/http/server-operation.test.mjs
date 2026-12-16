import assert from "node:assert/strict";
import console from "node:console";
import test from "node:test";
import { startServerOperation } from "../../src/lib/http/server-operation.ts";

test("unexpected failures return a reference ID shared with a minimal structured log", async (t) => {
  const errors = t.mock.method(console, "error", () => {});
  const unavailable = startServerOperation("invite.redeem");
  assert.equal(errors.mock.callCount(), 0);

  const response = unavailable("redemption_unavailable", "Invite redemption is unavailable.");
  const result = await response.json();
  const [logged] = errors.mock.calls[0].arguments;
  const entry = JSON.parse(logged);

  assert.equal(response.status, 503);
  assert.equal(response.headers.get("cache-control"), "no-store");
  assert.equal(result.code, "redemption_unavailable");
  assert.match(result.referenceId, /^[0-9a-f-]{36}$/);
  assert.equal(result.message, `Invite redemption is unavailable. Reference: ${result.referenceId}`);
  assert.ok(entry.elapsedMs >= 0);
  assert.deepEqual(entry, {
    level: "error",
    operation: "invite.redeem",
    referenceId: result.referenceId,
    elapsedMs: entry.elapsedMs,
    code: result.code,
  });
  assert.equal(errors.mock.callCount(), 1);
});

import assert from "node:assert/strict";
import process from "node:process";
import test from "node:test";
import { isHostInvitationIssuanceEnabled } from "../../src/lib/events/host-invitation-rollout.ts";

test("with acceptance available, issuance still requires an explicit deployment opt-in", (t) => {
  const key = "TAAL_HOST_INVITATIONS_ENABLED";
  const original = process.env[key];
  t.after(() => {
    if (original === undefined) delete process.env[key];
    else process.env[key] = original;
  });

  delete process.env[key];
  assert.equal(isHostInvitationIssuanceEnabled(), false);
  for (const value of ["false", "1", "TRUE"]) {
    process.env[key] = value;
    assert.equal(isHostInvitationIssuanceEnabled(), false);
  }
  process.env[key] = "true";
  assert.equal(isHostInvitationIssuanceEnabled(), true);
});

import assert from "node:assert/strict";
import { Buffer } from "node:buffer";
import { createHash, randomUUID } from "node:crypto";
import { readFile } from "node:fs/promises";
import process from "node:process";
import test from "node:test";
import { initializeApp } from "firebase-admin/app";
import { getFirestore, Timestamp } from "firebase-admin/firestore";
import { appOrigin, signIn } from "./emulator-session.mjs";

process.env.FIRESTORE_EMULATOR_HOST ??= "127.0.0.1:8080";
const db = getFirestore(initializeApp({ projectId: "demo-taal" }));
const ownerFixture = process.env.TAAL_TEST_PROJECT_OWNER_SESSION_FILE;

function request(path, account, { method = "GET", body, origin = appOrigin } = {}) {
  return fetch(appOrigin + path, {
    method, redirect: "manual",
    headers: { origin, "content-type": "application/json", ...(account && { cookie: account.cookie }) },
    ...(body && { body: JSON.stringify(body) }),
  });
}

function accept(account, invite, origin) {
  return request("/api/host/invitations/accept", account, { method: "POST", body: { invite }, origin });
}

test("a host invitation is consumed once by the intended signed-in Google account", {
  skip: !ownerFixture && "Set TAAL_TEST_PROJECT_OWNER_SESSION_FILE to an emulator owner session.",
}, async (t) => {
  const owner = JSON.parse(await readFile(ownerFixture, "utf8"));
  const [recipient, other] = await Promise.all([signIn(), signIn()]);
  const { email } = JSON.parse(Buffer.from(recipient.idToken.split(".")[1], "base64url").toString("utf8"));
  const host = db.collection("hostAccounts").doc(recipient.uid);
  const profile = db.collection("hostInvitationRecipients").doc(createHash("sha256").update(email).digest("hex"));
  t.after(() => Promise.all([host.delete(), profile.delete()]));

  async function createInvite() {
    const issued = await request("/api/host/invitations", owner, { method: "POST", body: { email } });
    assert.equal(issued.status, 201);
    const { id } = await issued.json();
    const record = db.collection("hostInvitations").doc(id);
    const job = db.collection("emailDeliveries").doc(`host-invite-${id}`);
    const token = (await job.get()).get("token");
    t.after(() => Promise.all([record.delete(), job.delete()]));
    return { id, record, segment: id + "-" + token };
  }

  const expired = await createInvite();
  await expired.record.update({ expiresAt: Timestamp.fromMillis(Date.now() - 60_000) });
  assert.equal((await accept(recipient, expired.segment)).status, 404);

  const revoked = await createInvite();
  assert.equal((await request("/api/host/invitations", owner, { method: "PATCH", body: { id: revoked.id } })).status, 204);
  assert.equal((await accept(recipient, revoked.segment)).status, 404);

  const live = await createInvite();
  const path = `/host/invite/${live.segment}`;
  const signedOut = await request(path);
  assert.equal(signedOut.status, 200);
  const signInPage = await signedOut.text();
  assert.match(signInPage, /Continue with Google/);
  assert.doesNotMatch(signInPage, /Get a code by text/);
  assert.ok(!signInPage.includes(email));

  assert.equal((await accept(undefined, live.segment)).status, 401);
  assert.equal((await accept(other, live.segment)).status, 404);
  assert.equal((await accept(recipient, live.segment, "https://example.test")).status, 403);
  assert.equal((await accept(recipient, live.segment.slice(0, 37) + "0".repeat(43))).status, 404);

  const preview = await request(path, recipient);
  assert.equal(preview.status, 200);
  assert.match(await preview.text(), /Accept host invitation/);
  assert.equal((await host.get()).exists, false);
  assert.equal((await request("/host/events", recipient)).status, 404);

  const results = await Promise.all([accept(recipient, live.segment), accept(recipient, live.segment)]);
  assert.deepEqual(results.map(({ status }) => status).sort(), [204, 404]);
  assert.equal((await live.record.get()).get("acceptedByUid"), recipient.uid);
  assert.equal((await host.get()).exists, true);
  assert.equal((await db.collection("hostAccounts").doc(other.uid).get()).exists, false);
  assert.equal((await request("/host/events", recipient)).status, 200);
  assert.equal((await request(path, recipient)).status, 404);

  const response = await request("/api/host/events", recipient, {
    method: "POST", body: { requestId: randomUUID(), name: "New host event", startAt: null },
  });
  assert.equal(response.status, 201);
  const { eventId } = await response.json();
  t.after(() => db.recursiveDelete(db.collection("events").doc(eventId)));
});

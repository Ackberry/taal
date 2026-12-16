import assert from "node:assert/strict";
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
const digest = (value) => createHash("sha256").update(value).digest("hex");

function manage(account, body, method = "POST") {
  return fetch(`${appOrigin}/api/host/invitations`, {
    method,
    headers: { origin: appOrigin, "content-type": "application/json", ...(account && { cookie: account.cookie }) },
    body: JSON.stringify(body),
  });
}

test("only the project owner can issue or revoke a scoped, deduplicated host invitation", {
  skip: !ownerFixture && "Set TAAL_TEST_PROJECT_OWNER_SESSION_FILE to an emulator owner session.",
}, async (t) => {
  const owner = JSON.parse(await readFile(ownerFixture, "utf8"));
  const [host, guest] = await Promise.all([signIn(), signIn()]);
  const approved = db.collection("hostAccounts").doc(host.uid);
  await approved.create({ approvedAt: Timestamp.now() });
  t.after(() => approved.delete());

  const email = `invited-${randomUUID()}@example.test`;
  assert.equal((await manage(null, { email })).status, 401);
  assert.equal((await manage(host, { email })).status, 404);
  assert.equal((await manage(guest, { email })).status, 404);
  assert.equal((await manage(owner, { email: "wrong" })).status, 400);
  const issued = await Promise.all([manage(owner, { email: email.toUpperCase() }), manage(owner, { email })]);
  assert.deepEqual(issued.map(({ status }) => status).sort(), [200, 201]);
  const [first, second] = await Promise.all(issued.map((response) => response.json()));
  assert.deepEqual(first, second);
  assert.deepEqual(Object.keys(first).sort(), ["email", "expiresAt", "id", "status"]);
  assert.equal(first.email, email);
  assert.equal(first.status, "pending");

  const invite = db.collection("hostInvitations").doc(first.id);
  const deliveryRef = db.collection("emailDeliveries").doc(`host-invite-${first.id}`);
  const recipient = db.collection("hostInvitationRecipients").doc(digest(email));
  t.after(() => Promise.all([invite.delete(), deliveryRef.delete(), recipient.delete()]));
  const [record, delivery] = await db.getAll(invite, deliveryRef);
  assert.equal(delivery.get("state"), "queued");
  assert.equal(record.get("tokenHash"), digest(delivery.get("token")));
  assert.equal(record.get("token"), undefined);

  const page = await fetch(`${appOrigin}/host/invitations`, { headers: { cookie: owner.cookie } });
  assert.equal(page.status, 200);
  const html = await page.text();
  assert.ok(html.includes(email));
  assert.ok(!html.includes(delivery.get("token")));

  assert.equal((await manage(host, { id: first.id }, "PATCH")).status, 404);
  assert.equal((await manage(owner, { id: first.id }, "PATCH")).status, 204);
  assert.equal((await manage(owner, { id: first.id }, "PATCH")).status, 204);
  assert.equal((await deliveryRef.get()).get("state"), "skipped");
  assert.equal((await deliveryRef.get()).get("token"), undefined);
});

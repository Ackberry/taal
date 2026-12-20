import assert from "node:assert/strict";
import { randomUUID } from "node:crypto";
import process from "node:process";
import test from "node:test";
import { initializeApp } from "firebase-admin/app";
import { getAuth } from "firebase-admin/auth";
import { getFirestore } from "firebase-admin/firestore";
import { appOrigin, signIn, signInByPhone } from "../events/emulator-session.mjs";

process.env.FIREBASE_AUTH_EMULATOR_HOST = "127.0.0.1:9099";
process.env.FIRESTORE_EMULATOR_HOST = "127.0.0.1:8080";
const app = initializeApp({ projectId: "demo-taal" });
const auth = getAuth(app);
const db = getFirestore(app);

function patchEmail(account, body, { origin = appOrigin, contentType = "application/json" } = {}) {
  return fetch(`${appOrigin}/api/account/contact-email`, {
    method: "PATCH",
    headers: { origin, "content-type": contentType, ...(account && { cookie: account.cookie }) },
    body: JSON.stringify(body),
  });
}

async function accountPage(account) {
  const response = await fetch(`${appOrigin}/account`, { headers: { cookie: account.cookie } });
  assert.equal(response.status, 200);
  return response.text();
}

async function expectResponse(response, status, expected) {
  assert.equal(response.status, status, await response.clone().text());
  assert.equal(response.headers.get("cache-control"), "no-store");
  const body = await response.json();
  if (status === 200) assert.deepEqual(body, expected);
  else assert.equal(body.code, expected);
}

test("an SMS guest can add and correct a private contact email", async (t) => {
  const guest = await signInByPhone();
  const record = db.collection("guestContacts").doc(guest.uid);
  t.after(() => record.delete());

  assert.match(await accountPage(guest), /<input[^>]*id="contact-email"[^>]*value=""/);

  const contactEmail = "Guest+updates@Example.test";
  await expectResponse(await patchEmail(guest, { contactEmail: ` ${contactEmail} ` }), 200, { contactEmail });
  assert.equal((await record.get()).get("contactEmail"), contactEmail);
  assert.match(await accountPage(guest), /<input[^>]*id="contact-email"[^>]*value="Guest\+updates@Example\.test"/);

  for (const invalid of ["", "missing-domain@", "bad..dots@example.test", "bad@example.-test", "bad@example.test\n"]) {
    await expectResponse(await patchEmail(guest, { contactEmail: invalid }), 400, "invalid_input");
  }
  assert.equal((await record.get()).get("contactEmail"), contactEmail);

  const corrected = "corrected@example.test";
  await expectResponse(await patchEmail(guest, { contactEmail: corrected }), 200, { contactEmail: corrected });
  assert.equal((await record.get()).get("contactEmail"), corrected);
  assert.match(await accountPage(guest), /<input[^>]*id="contact-email"[^>]*value="corrected@example\.test"/);
  assert.equal((await auth.getUser(guest.uid)).email, undefined);

  const directRead = await fetch(
    `http://127.0.0.1:8080/v1/projects/demo-taal/databases/(default)/documents/${record.path}`,
    { headers: { authorization: `Bearer ${guest.idToken}` } },
  );
  assert.equal(directRead.status, 403);
});

test("only a same-origin SMS session can edit its own contact email", async (t) => {
  const guest = await signInByPhone();
  const google = await signIn();
  const guestRecord = db.collection("guestContacts").doc(guest.uid);
  const otherRecord = db.collection("guestContacts").doc(google.uid);
  t.after(() => guestRecord.delete());

  const body = { contactEmail: "guest@example.test" };
  await expectResponse(await patchEmail(guest, body), 200, body);
  await expectResponse(await patchEmail(null, body), 401, "sign_in_required");
  await expectResponse(await patchEmail(google, body), 403, "sms_sign_in_required");
  await expectResponse(await patchEmail(guest, body, { origin: "https://example.test" }), 403, "invalid_origin");
  await expectResponse(await patchEmail(guest, body, { contentType: "text/plain" }), 415, "invalid_content_type");
  await expectResponse(await patchEmail(guest, { uid: google.uid, contactEmail: "other@example.test" }), 400, "invalid_input");

  assert.equal((await guestRecord.get()).get("contactEmail"), body.contactEmail);
  assert.equal((await otherRecord.get()).exists, false);
  assert.doesNotMatch(await accountPage(google), /<input[^>]*id="contact-email"/);
});

test("a saved contact email cannot identify an SMS guest in manual host lookup", async (t) => {
  const [guest, owner] = await Promise.all([signInByPhone(), signIn()]);
  const contact = db.collection("guestContacts").doc(guest.uid);
  const event = db.collection("events").doc(`test-${randomUUID()}`);
  t.after(async () => {
    await Promise.all([contact.delete(), event.delete()]);
  });
  await event.create({ ownerUid: owner.uid, name: "Test event" });

  const body = { contactEmail: `${randomUUID()}@example.test` };
  await expectResponse(await patchEmail(guest, body), 200, body);

  const response = await fetch(`${appOrigin}/api/host/events/${event.id}/guests`, {
    method: "POST",
    headers: { origin: appOrigin, "content-type": "application/json", cookie: owner.cookie },
    body: JSON.stringify({ signIn: body.contactEmail }),
  });
  await expectResponse(response, 404, "guest_unavailable");
  assert.equal((await event.collection("participants").get()).empty, true);
});

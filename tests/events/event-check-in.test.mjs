import assert from "node:assert/strict";
import { createHash, randomUUID } from "node:crypto";
import process from "node:process";
import test from "node:test";
import { initializeApp } from "firebase-admin/app";
import { getFirestore, Timestamp } from "firebase-admin/firestore";
import { appOrigin, signIn } from "./emulator-session.mjs";

process.env.FIRESTORE_EMULATOR_HOST ??= "127.0.0.1:8080";
const db = getFirestore(initializeApp({ projectId: "demo-taal" }));

function checkIn(eventId, account, body, method = "POST") {
  return fetch(`${appOrigin}/api/events/${eventId}/check-in`, {
    method,
    headers: { origin: appOrigin, "content-type": "application/json", ...(account && { cookie: account.cookie }) },
    body: JSON.stringify(body),
  });
}

function member(event, account) {
  return event.collection("participants").doc(createHash("sha256").update(account.uid).digest("hex"));
}

test("event check-in requires current authority and admits a pass only once", async (t) => {
  const [host, attendee, helper] = await Promise.all([signIn(), signIn(), signIn()]);
  const event = db.collection("events").doc(`check-in-${randomUUID()}`);
  const other = db.collection("events").doc(`check-in-${randomUUID()}`);
  const attendeeRecord = member(event, attendee);
  const helperRecord = member(event, helper);
  t.after(() => Promise.all([db.recursiveDelete(event), db.recursiveDelete(other)]));

  await db.batch()
    .create(event, { ownerUid: host.uid, name: "Check-in Test", startAt: null, capacity: null })
    .create(other, { ownerUid: host.uid, name: "Other Event" })
    .create(attendeeRecord, { uid: attendee.uid, membershipStatus: "active", rsvpStatus: "waitlisted" })
    .create(helperRecord, { uid: helper.uid, membershipStatus: "active", rsvpStatus: "confirmed" })
    .commit();

  assert.equal((await checkIn(event.id, null, { action: "pass" })).status, 401);
  assert.equal((await checkIn(event.id, attendee, { action: "pass" })).status, 404);
  await attendeeRecord.update({ rsvpStatus: "confirmed" });

  const pass = await checkIn(event.id, attendee, { action: "pass" });
  assert.equal(pass.status, 200);
  const { token, qrImage } = await pass.json();
  assert.match(token, /^[A-Za-z0-9_-]{43}$/);
  assert.match(qrImage, /^data:image\/png;base64,/);
  assert.equal((await (await checkIn(event.id, attendee, { action: "pass" })).json()).token, token);
  assert.equal((await checkIn(event.id, helper, { token })).status, 404);
  assert.equal((await (await checkIn(other.id, host, { token })).json()).status, "invalid_pass");

  const permission = { participantId: helperRecord.id, allowed: true };
  assert.equal((await checkIn(event.id, helper, permission, "PATCH")).status, 404);
  assert.equal((await checkIn(event.id, host, permission, "PATCH")).status, 204);

  const outcomes = await Promise.all([checkIn(event.id, host, { token }), checkIn(event.id, helper, { token })]);
  assert.deepEqual((await Promise.all(outcomes.map(async (result) => (await result.json()).status))).sort(),
    ["admitted", "already_checked_in"]);
  assert.equal((await event.collection("auditEntries").get()).size, 1);
  assert.equal((await checkIn(event.id, host, { ...permission, allowed: false }, "PATCH")).status, 204);
  assert.equal((await checkIn(event.id, helper, { token })).status, 404);

  await attendeeRecord.update({ membershipStatus: "canceled" });
  assert.equal((await (await checkIn(event.id, host, { token })).json()).status, "invalid_pass");
  await attendeeRecord.update({ membershipStatus: "active", rsvpStatus: "none" });
  const newRsvp = await fetch(`${appOrigin}/api/events/${event.id}/rsvp`, {
    method: "POST", headers: { origin: appOrigin, cookie: attendee.cookie },
  });
  assert.equal((await newRsvp.json()).rsvpStatus, "confirmed");
  const replacement = await (await checkIn(event.id, attendee, { action: "pass" })).json();
  assert.notEqual(replacement.token, token);
  assert.equal((await (await checkIn(event.id, host, { token })).json()).status, "invalid_pass");
  assert.equal((await (await checkIn(event.id, host, { token: replacement.token })).json()).status, "admitted");

  await attendeeRecord.update({ membershipStatus: "removed", blockedAt: Timestamp.now() });
  assert.equal((await (await checkIn(event.id, host, { token: replacement.token })).json()).status, "invalid_pass");
});

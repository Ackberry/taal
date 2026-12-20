import assert from "node:assert/strict";
import { createHash, randomInt, randomUUID } from "node:crypto";
import process from "node:process";
import test from "node:test";
import { initializeApp } from "firebase-admin/app";
import { getAuth } from "firebase-admin/auth";
import { getFirestore, Timestamp } from "firebase-admin/firestore";
import { appOrigin, signIn } from "./emulator-session.mjs";

const authHost = "127.0.0.1:9099";
process.env.FIREBASE_AUTH_EMULATOR_HOST = authHost;
process.env.FIRESTORE_EMULATOR_HOST = "127.0.0.1:8080";
const app = initializeApp({ projectId: "demo-taal" });
const db = getFirestore(app);
const auth = getAuth(app);
const startAt = "2031-04-13T16:47:00.000Z";

async function createEvent(owner, capacity = null) {
  const event = db.collection("events").doc("test-" + randomUUID());
  await event.create({ ownerUid: owner.uid, capacity, name: "Private event", startAt: Timestamp.fromDate(new Date(startAt)) });
  return event;
}

function participant(event, uid) {
  return event.collection("participants").doc(createHash("sha256").update(uid).digest("hex"));
}

async function addMember(event, { uid }, fields = {}) {
  const ref = participant(event, uid);
  await ref.create({
    uid,
    membershipStatus: "active",
    blockedAt: null,
    rsvpStatus: "none",
    waitlistPosition: null,
    joinedAt: Timestamp.now(),
    ...fields,
  });
  return ref;
}

function confirm(event, owner, signIn, { origin = appOrigin, contentType = "application/json" } = {}) {
  return fetch(`${appOrigin}/api/host/events/${event.id}/guests`, {
    method: "POST",
    headers: { origin, "content-type": contentType, ...(owner && { cookie: owner.cookie }) },
    body: JSON.stringify({ signIn }),
  });
}

function eventView(event, account) {
  return fetch(`${appOrigin}/api/events/${event.id}`, { headers: { cookie: account.cookie } });
}

async function expectResponse(response, status, fields) {
  assert.equal(response.status, status, await response.clone().text());
  assert.equal(response.headers.get("cache-control"), "no-store");
  const body = await response.json();
  if (status === 200) assert.deepEqual(body, fields);
  else assert.equal(body.code, fields.code);
}

async function signInByPhone() {
  const line = String(randomInt(100, 200)).padStart(4, "0");
  const phone = `+1202555${line}`;
  const authOrigin = `http://${authHost}`;
  async function authRequest(action, body) {
    const response = await fetch(`${authOrigin}/identitytoolkit.googleapis.com/v1/accounts:${action}?key=demo-key`, {
      method: "POST",
      headers: { "content-type": "application/json" },
      body: JSON.stringify(body),
    });
    assert.equal(response.status, 200, await response.clone().text());
    return response.json();
  }

  const { sessionInfo } = await authRequest("sendVerificationCode", { phoneNumber: phone });
  const codes = await fetch(`${authOrigin}/emulator/v1/projects/demo-taal/verificationCodes`);
  assert.equal(codes.status, 200);
  const { verificationCodes } = await codes.json();
  const code = verificationCodes.find((entry) => entry.sessionInfo === sessionInfo)?.code;
  assert.match(code, /^[0-9]{6}$/);
  const { idToken, localId: uid } = await authRequest("signInWithPhoneNumber", { sessionInfo, code });
  const session = await fetch(`${appOrigin}/api/session`, {
    method: "POST",
    headers: { origin: appOrigin, "content-type": "application/json" },
    body: JSON.stringify({ idToken }),
  });
  assert.equal(session.status, 204);
  return { uid, cookie: session.headers.get("set-cookie").split(";")[0], formattedPhone: `(202) 555-${line}` };
}

const confirmed = { rsvpStatus: "confirmed" };
const unavailable = { code: "guest_unavailable" };
const full = { code: "capacity_reached" };

test("only the signed-in event owner can add an eligible exact sign-in match", async () => {
  const [owner, guest, blocked, disabled, unverified] = await Promise.all(Array.from({ length: 5 }, () => signIn()));
  const event = await createEvent(owner);
  const blockedRef = await addMember(event, blocked, { membershipStatus: "removed", blockedAt: Timestamp.now() });
  const before = (await blockedRef.get()).data();
  await auth.updateUser(disabled.uid, { disabled: true });
  await auth.updateUser(unverified.uid, { emailVerified: false });

  await expectResponse(await confirm(event, null, guest.email), 401, { code: "sign_in_required" });
  await expectResponse(await confirm(event, guest, guest.email), 404, { code: "event_unavailable" });
  await expectResponse(await confirm(event, owner, guest.email, { origin: "https://example.test" }), 403, { code: "invalid_origin" });
  await expectResponse(await confirm(event, owner, guest.email, { contentType: "text/plain" }), 415, { code: "invalid_content_type" });
  await expectResponse(await confirm(event, owner, guest.email.split("@")[0]), 400, { code: "invalid_input" });
  await expectResponse(await confirm(event, owner, guest.email.slice(1)), 404, unavailable);
  await expectResponse(await confirm(event, owner, "+14165550107"), 400, { code: "invalid_input" });

  for (const account of [owner, blocked, disabled, unverified]) {
    await expectResponse(await confirm(event, owner, account.email), 404, unavailable);
  }
  assert.deepEqual((await blockedRef.get()).data(), before);
  assert.equal((await event.collection("participants").get()).size, 1);
  assert.equal((await event.get()).get("rsvpSequence"), undefined);
});

test("an exact email or U.S. phone confirmation grants direct access without an invite", async () => {
  const [owner, googleGuest, phoneGuest] = await Promise.all([signIn(), signIn(), signInByPhone()]);
  const event = await createEvent(owner);
  const email = `${randomUUID()}@example.test`;
  await auth.updateUser(phoneGuest.uid, { email, emailVerified: true });
  await expectResponse(await confirm(event, owner, email), 404, unavailable);

  for (const [guest, signIn] of [[googleGuest, ` ${googleGuest.email.toUpperCase()} `], [phoneGuest, phoneGuest.formattedPhone]]) {
    assert.equal((await eventView(event, guest)).status, 404);
    await expectResponse(await confirm(event, owner, signIn), 200, confirmed);
    const view = await eventView(event, guest);
    assert.equal(view.status, 200);
    assert.deepEqual(await view.json(), {
      name: "Private event", role: "guest", rsvpStatus: "confirmed", details: { startAt },
    });
  }
  assert.equal((await event.collection("participants").get()).size, 2);
});

test("manual confirmation preserves waitlist order and works after capacity increases", async () => {
  const [owner, first, second, incoming] = await Promise.all([signIn(), signIn(), signIn(), signIn()]);
  const event = await createEvent(owner, 1);
  const earlier = await addMember(event, first, { rsvpStatus: "waitlisted", waitlistPosition: 1 });
  const later = await addMember(event, second, { rsvpStatus: "waitlisted", waitlistPosition: 2 });

  await expectResponse(await confirm(event, owner, incoming.email), 409, full);
  await expectResponse(await confirm(event, owner, second.email), 409, full);
  assert.equal((await earlier.get()).get("rsvpStatus"), "waitlisted");
  assert.equal((await later.get()).get("waitlistPosition"), 2);
  assert.equal((await participant(event, incoming.uid).get()).exists, false);

  await expectResponse(await confirm(event, owner, first.email), 200, confirmed);
  assert.equal((await earlier.get()).get("rsvpStatus"), "confirmed");
  assert.equal((await earlier.get()).get("waitlistPosition"), null);
  assert.equal((await later.get()).get("rsvpStatus"), "waitlisted");

  const capacity = await fetch(`${appOrigin}/api/host/events/${event.id}/capacity`, {
    method: "PATCH",
    headers: { origin: appOrigin, cookie: owner.cookie, "content-type": "application/json" },
    body: JSON.stringify({ capacity: 3, removeParticipantIds: [] }),
  });
  assert.equal(capacity.status, 200, await capacity.clone().text());
  assert.equal((await later.get()).get("rsvpStatus"), "confirmed");
  await expectResponse(await confirm(event, owner, incoming.email), 200, confirmed);
});

test("competing additions share the last slot and retries do not consume it again", async () => {
  const [owner, first, second] = await Promise.all([signIn(), signIn(), signIn()]);
  const event = await createEvent(owner, 1);
  const results = await Promise.all([first, second].map(({ email }) => confirm(event, owner, email)));
  assert.deepEqual(results.map(({ status }) => status).sort(), [200, 409]);
  const winner = results.findIndex(({ status }) => status === 200);
  await expectResponse(results[winner], 200, confirmed);
  await expectResponse(results[1 - winner], 409, full);
  const ref = participant(event, [first, second][winner].uid);
  const before = (await ref.get()).data();
  const retries = await Promise.all([1, 2].map(() => confirm(event, owner, [first, second][winner].email)));
  for (const response of retries) await expectResponse(response, 200, confirmed);
  assert.deepEqual((await ref.get()).data(), before);
  assert.equal((await event.collection("participants").get()).size, 1);
  assert.equal((await event.get()).get("rsvpSequence"), 1);
});

test("a manual confirmation and a guest RSVP cannot both take the last spot", async () => {
  const [owner, manual, guest] = await Promise.all([signIn(), signIn(), signIn()]);
  const event = await createEvent(owner, 1);
  const guestRef = await addMember(event, guest);
  const [addition, rsvp] = await Promise.all([
    confirm(event, owner, manual.email),
    fetch(`${appOrigin}/api/events/${event.id}/rsvp`, {
      method: "POST", headers: { origin: appOrigin, cookie: guest.cookie },
    }),
  ]);
  const manualWon = addition.status === 200;
  const guestStatus = manualWon ? "waitlisted" : "confirmed";
  await expectResponse(addition, manualWon ? 200 : 409, manualWon ? confirmed : full);
  await expectResponse(rsvp, 200, { rsvpStatus: guestStatus });
  assert.equal((await guestRef.get()).get("rsvpStatus"), guestStatus);
  assert.equal((await participant(event, manual.uid).get()).exists, manualWon);
  assert.equal((await event.collection("participants").where("rsvpStatus", "==", "confirmed").get()).size, 1);
});

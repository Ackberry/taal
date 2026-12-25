import assert from "node:assert/strict";
import { createHash, randomBytes, randomUUID } from "node:crypto";
import process from "node:process";
import test from "node:test";
import { setTimeout } from "node:timers/promises";
import { initializeApp } from "firebase-admin/app";
import { getAuth } from "firebase-admin/auth";
import { getFirestore, Timestamp } from "firebase-admin/firestore";
import { appOrigin, signIn, signInByPhone } from "./emulator-session.mjs";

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

function remove(event, owner, participantId, origin = appOrigin) {
  return fetch(`${appOrigin}/api/host/events/${event.id}/guests/${participantId}`, {
    method: "DELETE",
    headers: { origin, ...(owner && { cookie: owner.cookie }) },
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

test("an exact email or U.S. phone confirmation grants direct access without an invite", async (t) => {
  const [owner, googleGuest, phoneAccount] = await Promise.all([signIn(), signIn(), signInByPhone()]);
  const event = await createEvent(owner);
  const email = `${randomUUID()}@example.test`;
  // Test phone numbers come from a small shared pool, and other suites expect phone accounts without an
  // email, so remove the account. Signing in with the number again creates a fresh one.
  t.after(() => auth.deleteUser(phoneAccount.uid));
  await auth.updateUser(phoneAccount.uid, { email, emailVerified: true });
  // The Auth emulator revokes sessions signed in before an email change, to the second, so sign in again.
  const phoneGuest = await signInByPhone({ line: phoneAccount.line });
  assert.equal(phoneGuest.uid, phoneAccount.uid);
  await expectResponse(await confirm(event, owner, email), 404, unavailable);

  for (const [guest, signIn] of [[googleGuest, ` ${googleGuest.email.toUpperCase()} `], [phoneGuest, phoneGuest.formattedPhone]]) {
    assert.equal((await eventView(event, guest)).status, 404);
    await expectResponse(await confirm(event, owner, signIn), 200, confirmed);
    const view = await eventView(event, guest);
    assert.equal(view.status, 200);
    assert.deepEqual(await view.json(), {
      name: "Private event", role: "guest", rsvpStatus: "confirmed", details: { startAt }, songRequestsOpen: true,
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

test("only the signed-in event owner can remove an active guest", async () => {
  const [owner, guest] = await Promise.all([signIn(), signIn()]);
  const event = await createEvent(owner, 1);
  const guestRef = await addMember(event, guest, { rsvpStatus: "confirmed" });
  const before = (await guestRef.get()).data();

  await expectResponse(await remove(event, null, guestRef.id), 401, { code: "sign_in_required" });
  await expectResponse(await remove(event, guest, guestRef.id), 404, { code: "event_unavailable" });
  await expectResponse(await remove(event, owner, guestRef.id, "https://example.test"), 403, { code: "invalid_origin" });
  await expectResponse(await remove(event, owner, "invalid"), 400, { code: "invalid_input" });
  await expectResponse(await remove(event, owner, participant(event, owner.uid).id), 404, unavailable);
  assert.deepEqual((await guestRef.get()).data(), before);
});

test("concurrent removals block only this event and promote the oldest waiter once", async () => {
  const [owner, guest, first, second, visitor] = await Promise.all(Array.from({ length: 5 }, () => signIn()));
  const event = await createEvent(owner, 1);
  await event.update({ listed: true });
  const otherEvent = await createEvent(owner);
  await addMember(otherEvent, guest, { rsvpStatus: "confirmed" });
  const guestRef = await addMember(event, guest, { rsvpStatus: "confirmed" });
  const [firstRef, secondRef] = await Promise.all([
    addMember(event, first, { rsvpStatus: "waitlisted", waitlistPosition: 4 }),
    addMember(event, second, { rsvpStatus: "waitlisted", waitlistPosition: 7 }),
  ]);

  assert.equal((await (await eventView(event, guest)).json()).rsvpStatus, "confirmed");
  assert.equal((await (await eventView(event, visitor)).json()).role, "preview");
  const responses = await Promise.all([remove(event, owner, guestRef.id), remove(event, owner, guestRef.id)]);
  const outcomes = [];
  for (const response of responses) {
    assert.equal(response.status, 200, await response.clone().text());
    assert.equal(response.headers.get("cache-control"), "no-store");
    outcomes.push(await response.json());
  }
  assert.deepEqual(outcomes.sort((first, second) => first.promotedCount - second.promotedCount), [
    { removed: false, promotedCount: 0 },
    { removed: true, promotedCount: 1 },
  ]);

  const blocked = (await guestRef.get()).data();
  assert.equal(blocked.membershipStatus, "removed");
  assert.ok(blocked.blockedAt instanceof Timestamp);
  assert.equal(blocked.rsvpStatus, "none");
  assert.equal(blocked.waitlistPosition, null);
  assert.equal((await firstRef.get()).get("rsvpStatus"), "confirmed");
  assert.equal((await secondRef.get()).get("rsvpStatus"), "waitlisted");
  assert.equal((await event.get()).get("capacity"), 1);

  const [emails, texts] = await Promise.all([
    db.collection("eventEmailBatches").where("eventId", "==", event.id).get(),
    db.collection("smsDeliveries").where("eventId", "==", event.id).get(),
  ]);
  assert.equal(emails.size, 1);
  assert.equal(emails.docs[0].get("kind"), "rsvp-confirmation");
  assert.deepEqual(emails.docs[0].get("recipients").map(({ participantId }) => participantId), [firstRef.id]);
  assert.equal(texts.size, 1);
  assert.equal(texts.docs[0].get("kind"), "waitlist-approval");
  assert.equal(texts.docs[0].get("recipient.participantId"), firstRef.id);

  assert.equal((await eventView(event, guest)).status, 404);
  assert.equal((await eventView(otherEvent, guest)).status, 200);
  assert.equal((await (await eventView(event, visitor)).json()).role, "preview");
  for (const [account, visible] of [[guest, false], [visitor, true]]) {
    const home = await fetch(appOrigin, { headers: { cookie: account.cookie } });
    assert.equal(home.status, 200);
    assert.equal((await home.text()).includes(`href="/events/${event.id}"`), visible);
  }
  const rsvp = await fetch(`${appOrigin}/api/events/${event.id}/rsvp`, {
    method: "POST", headers: { origin: appOrigin, cookie: guest.cookie },
  });
  assert.equal(rsvp.status, 404);

  for (const slug of ["first-link", "second-link"]) {
    const token = randomBytes(32).toString("base64url");
    await db.collection("eventInvites").doc(token).create({
      eventId: event.id,
      slug,
      createdAt: Timestamp.now(),
      expiresAt: Timestamp.fromMillis(Date.now() + 60_000),
      expirationMode: "manual",
      disabledAt: null,
    });
    for (const [account, status] of [[guest, 404], [visitor, 200]]) {
      const redemption = await fetch(`${appOrigin}/api/invites/redeem`, {
        method: "POST",
        headers: { origin: appOrigin, cookie: account.cookie, "content-type": "application/json" },
        body: JSON.stringify({ invite: `${slug}-${token}` }),
      });
      assert.equal(redemption.status, status, await redemption.text());
    }
  }
  assert.deepEqual((await guestRef.get()).data(), blocked);
});

test("removing waitlisted and unresponded guests does not promote anyone", async () => {
  const owner = await signIn();
  const event = await createEvent(owner, 1);
  const waiting = await addMember(event, { uid: randomUUID() }, { rsvpStatus: "waitlisted", waitlistPosition: 1 });
  const later = await addMember(event, { uid: randomUUID() }, { rsvpStatus: "waitlisted", waitlistPosition: 2 });
  const unresponded = await addMember(event, { uid: randomUUID() });

  for (const ref of [waiting, unresponded]) {
    await expectResponse(await remove(event, owner, ref.id), 200, { removed: true, promotedCount: 0 });
    const removed = (await ref.get()).data();
    assert.ok(removed.blockedAt instanceof Timestamp);
    assert.equal(removed.membershipStatus, "removed");
    assert.equal(removed.rsvpStatus, "none");
    assert.equal(removed.waitlistPosition, null);
  }
  assert.equal((await later.get()).get("rsvpStatus"), "waitlisted");
  assert.equal((await event.get()).get("capacity"), 1);
});

const lookupLimit = 60;
const lookupAttempts = ({ uid }) =>
  db.collection("guestLookupAttempts").doc(createHash("sha256").update(uid).digest("hex"));

/** Starts the host partway through a window, so a test doesn't need to send every earlier lookup. */
function seedLookups(host, count, resetsAt = Date.now() + 5 * 60_000) {
  return lookupAttempts(host).set({ count, resetsAt: Timestamp.fromMillis(resetsAt) });
}

async function expectLimited(response, maxSeconds = 5 * 60) {
  await expectResponse(response, 429, { code: "rate_limited" });
  const retryAfter = Number(response.headers.get("retry-after"));
  assert.ok(Number.isInteger(retryAfter) && retryAfter >= 1 && retryAfter <= maxSeconds, String(retryAfter));
}

test("a host's failed and successful lookups share one limit across events, and other hosts keep theirs", async () => {
  const [host, otherHost, guest, late] = await Promise.all([signIn(), signIn(), signIn(), signIn()]);
  const [event, secondEvent, fullEvent, otherEvent] = await Promise.all([
    createEvent(host), createEvent(host), createEvent(host, 1), createEvent(otherHost),
  ]);
  await addMember(fullEvent, { uid: randomUUID() }, { rsvpStatus: "confirmed" });

  // Requests that never reach a lookup don't count.
  await expectResponse(await confirm(event, host, "not an address"), 400, { code: "invalid_input" });
  await expectResponse(await confirm(otherEvent, host, guest.email), 404, { code: "event_unavailable" });
  assert.equal((await lookupAttempts(host).get()).exists, false);

  await expectResponse(await confirm(event, host, guest.email), 200, confirmed);
  const { count, resetsAt } = (await lookupAttempts(host).get()).data();
  assert.equal(count, 1);
  const windowMs = resetsAt.toMillis() - Date.now();
  assert.ok(windowMs > 9 * 60_000 && windowMs <= 10 * 60_000, String(windowMs));

  await seedLookups(host, lookupLimit - 4);
  await expectResponse(await confirm(event, host, guest.email), 200, confirmed);
  await expectResponse(await confirm(event, host, `${randomUUID()}@example.test`), 404, unavailable);
  await expectResponse(await confirm(fullEvent, host, late.email), 409, full);
  await expectResponse(await confirm(secondEvent, host, guest.email), 200, confirmed);
  assert.equal((await lookupAttempts(host).get()).get("count"), lookupLimit);

  const before = (await event.get()).data();
  const answers = [];
  // An eligible account and an unknown address get the same answer on every event the host owns.
  for (const [target, address] of [[event, late.email], [secondEvent, late.email], [event, `${randomUUID()}@example.test`]]) {
    const response = await confirm(target, host, address);
    await expectLimited(response.clone());
    answers.push((await response.json()).code);
    assert.equal((await participant(target, late.uid).get()).exists, false);
  }
  assert.deepEqual(answers, ["rate_limited", "rate_limited", "rate_limited"]);
  assert.deepEqual((await event.get()).data(), before);
  assert.equal((await lookupAttempts(host).get()).get("count"), lookupLimit);

  // Ownership is checked first, so a limited host learns nothing about someone else's event.
  await expectResponse(await confirm(otherEvent, host, late.email), 404, { code: "event_unavailable" });
  await expectResponse(await confirm(otherEvent, otherHost, late.email), 200, confirmed);
});

test("simultaneous lookups across events can't pass the limit", async () => {
  const [host, ...guests] = await Promise.all(Array.from({ length: 6 }, () => signIn()));
  const events = await Promise.all([createEvent(host), createEvent(host)]);
  await seedLookups(host, lookupLimit - 2);
  const responses = await Promise.all(guests.map(({ email }, index) => confirm(events[index % 2], host, email)));
  assert.deepEqual(responses.map(({ status }) => status).sort(), [200, 200, 429, 429, 429]);
  for (const [index, response] of responses.entries()) {
    if (response.status === 429) await expectLimited(response);
    assert.equal((await participant(events[index % 2], guests[index].uid).get()).exists, response.status === 200);
  }
  assert.equal((await lookupAttempts(host).get()).get("count"), lookupLimit);
});

test("a host can look up guests again once the window ends", async () => {
  const [host, guest] = await Promise.all([signIn(), signIn()]);
  const event = await createEvent(host);
  await seedLookups(host, lookupLimit, Date.now() + 2_000);
  const limited = await confirm(event, host, guest.email);
  await expectLimited(limited, 2);
  await setTimeout(Number(limited.headers.get("retry-after")) * 1_000);
  await expectResponse(await confirm(event, host, guest.email), 200, confirmed);
  assert.equal((await lookupAttempts(host).get()).get("count"), 1);
});

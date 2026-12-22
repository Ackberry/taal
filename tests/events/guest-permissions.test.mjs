import assert from "node:assert/strict";
import { createHash, randomBytes, randomUUID } from "node:crypto";
import process from "node:process";
import test from "node:test";
import { initializeApp } from "firebase-admin/app";
import { getFirestore, Timestamp } from "firebase-admin/firestore";
import { hasEventGrant } from "../../src/lib/events/event-grants.ts";
import { appOrigin, signIn } from "./emulator-session.mjs";

process.env.FIREBASE_AUTH_EMULATOR_HOST = "127.0.0.1:9099";
process.env.FIRESTORE_EMULATOR_HOST = "127.0.0.1:8080";
const app = initializeApp({ projectId: "demo-taal" });
const db = getFirestore(app);

async function createEvent(owner, capacity = null) {
  const event = db.collection("events").doc("test-" + randomUUID());
  await event.create({ ownerUid: owner.uid, capacity, name: "Private event", startAt: null });
  return event;
}

async function createInvite(event) {
  const token = randomBytes(32).toString("base64url");
  await db.collection("eventInvites").doc(token).create({
    eventId: event.id,
    slug: "guest-link",
    createdAt: Timestamp.now(),
    expiresAt: Timestamp.fromMillis(Date.now() + 60_000),
    expirationMode: "manual",
    disabledAt: null,
  });
  return "guest-link-" + token;
}

function guestRequest(path, account, { method = "POST", body } = {}) {
  return fetch(appOrigin + path, {
    method,
    headers: { origin: appOrigin, cookie: account.cookie, ...(body && { "content-type": "application/json" }) },
    body: body && JSON.stringify(body),
  });
}

function redeem(invite, account) {
  return guestRequest("/api/invites/redeem", account, { body: { invite } });
}

function rsvp(event, account, method = "POST") {
  return guestRequest(`/api/events/${event.id}/rsvp`, account, { method });
}

function confirmGuest(event, owner, guest) {
  return guestRequest(`/api/host/events/${event.id}/guests`, owner, { body: { signIn: guest.email } });
}

const allGrants = { grants: ["postAnnouncements", "editDetails"] };

function assertNoGrants(participant) {
  assert.equal(participant.grants, undefined);
  for (const grant of allGrants.grants) assert.equal(hasEventGrant(participant, grant), false);
}

async function addMember(event, { uid }, fields = {}) {
  const ref = event.collection("participants").doc(createHash("sha256").update(uid).digest("hex"));
  await ref.create({
    uid,
    membershipStatus: "active",
    blockedAt: null,
    rsvpStatus: "confirmed",
    waitlistPosition: null,
    joinedAt: Timestamp.now(),
    ...fields,
  });
  return ref;
}

function permissionsUrl(event, participantId) {
  return `${appOrigin}/api/host/events/${event.id}/guests/${participantId}/permissions`;
}

function readPermissions(event, participantId, account) {
  return fetch(permissionsUrl(event, participantId), { headers: account ? { cookie: account.cookie } : {} });
}

function savePermissions(event, participantId, account, body, { origin = appOrigin, contentType = "application/json" } = {}) {
  return fetch(permissionsUrl(event, participantId), {
    method: "PUT",
    headers: { origin, "content-type": contentType, ...(account && { cookie: account.cookie }) },
    body: typeof body === "string" ? body : JSON.stringify(body),
  });
}

async function expectResponse(response, status, fields) {
  assert.equal(response.status, status, await response.clone().text());
  assert.equal(response.headers.get("cache-control"), "no-store");
  const body = await response.json();
  if (status === 200) assert.deepEqual(body, fields);
  else assert.equal(body.code, fields.code);
}

async function auditEntries(event) {
  const snapshot = await event.collection("auditEntries").get();
  return snapshot.docs.map((doc) => doc.data()).sort((first, second) => first.createdAt.toMillis() - second.createdAt.toMillis());
}

test("only the signed-in event owner can view and change a guest's grants", async () => {
  const [owner, guest, outsider] = await Promise.all([signIn(), signIn(), signIn()]);
  const event = await createEvent(owner);
  const guestRef = await addMember(event, guest);
  const before = (await guestRef.get()).data();
  const grants = { grants: ["editDetails"] };

  await expectResponse(await readPermissions(event, guestRef.id), 401, { code: "sign_in_required" });
  await expectResponse(await savePermissions(event, guestRef.id, null, grants), 401, { code: "sign_in_required" });
  for (const account of [guest, outsider]) {
    await expectResponse(await readPermissions(event, guestRef.id, account), 404, { code: "event_unavailable" });
    await expectResponse(await savePermissions(event, guestRef.id, account, grants), 404, { code: "event_unavailable" });
  }
  const page = await fetch(`${appOrigin}/host/events/${event.id}/capacity`, { headers: { cookie: guest.cookie } });
  assert.equal(page.status, 404);

  await expectResponse(await savePermissions(event, guestRef.id, owner, grants, { origin: "https://example.test" }), 403,
    { code: "invalid_origin" });
  await expectResponse(await savePermissions(event, guestRef.id, owner, grants, { contentType: "text/plain" }), 415,
    { code: "invalid_content_type" });
  for (const body of [
    "not json", {}, { grants: "editDetails" }, { grants: ["manageGuests"] }, { grants: ["editDetails", "editDetails"] },
    { grants: [], extra: true }, [],
  ]) {
    await expectResponse(await savePermissions(event, guestRef.id, owner, body), 400, { code: "invalid_input" });
  }
  await expectResponse(await readPermissions(event, "not-a-participant", owner), 404, { code: "guest_unavailable" });
  await expectResponse(await savePermissions(event, "a".repeat(64), owner, grants), 409, { code: "stale_selection" });

  assert.deepEqual((await guestRef.get()).data(), before);
  assert.deepEqual(await auditEntries(event), []);
  await expectResponse(await readPermissions(event, guestRef.id, owner), 200, { participantId: guestRef.id, grants: [] });
});

test("a guest without a current confirmed RSVP cannot receive grants", async () => {
  const [owner, ...guests] = await Promise.all(Array.from({ length: 5 }, () => signIn()));
  const event = await createEvent(owner);
  const refs = await Promise.all([
    addMember(event, guests[0], { rsvpStatus: "none" }),
    addMember(event, guests[1], { rsvpStatus: "waitlisted", waitlistPosition: 1 }),
    addMember(event, guests[2], { membershipStatus: "canceled", rsvpStatus: "none" }),
    addMember(event, guests[3], { membershipStatus: "removed", rsvpStatus: "none", blockedAt: Timestamp.now() }),
  ]);

  for (const ref of refs) {
    const before = (await ref.get()).data();
    await expectResponse(await readPermissions(event, ref.id, owner), 404, { code: "guest_unavailable" });
    await expectResponse(await savePermissions(event, ref.id, owner, { grants: ["postAnnouncements"] }), 409,
      { code: "stale_selection" });
    assert.deepEqual((await ref.get()).data(), before);
  }
  assert.deepEqual(await auditEntries(event), []);
});

test("one save adds editing and removes posting without changing membership or RSVP", async () => {
  const [owner, guest] = await Promise.all([signIn(), signIn()]);
  const event = await createEvent(owner);
  const guestRef = await addMember(event, guest);
  const participantId = guestRef.id;

  await expectResponse(await savePermissions(event, participantId, owner, { grants: ["postAnnouncements"] }), 200,
    { participantId, grants: ["postAnnouncements"] });
  const before = (await guestRef.get()).data();

  await expectResponse(await savePermissions(event, participantId, owner, { grants: ["editDetails"] }), 200,
    { participantId, grants: ["editDetails"] });
  await expectResponse(await readPermissions(event, participantId, owner), 200, { participantId, grants: ["editDetails"] });
  assert.deepEqual((await guestRef.get()).data(), { ...before, grants: ["editDetails"] });

  const page = await fetch(`${appOrigin}/host/events/${event.id}/capacity`, { headers: { cookie: owner.cookie } });
  assert.equal(page.status, 200);
  const html = await page.text();
  assert.match(html, /Edit permissions/);
  assert.match(html, /Edit event details/);
  assert.doesNotMatch(html, /Publish announcements/);

  const entries = await auditEntries(event);
  assert.deepEqual(entries.map(({ action, actorUid, participantId: id, added, removed }) => ({ action, actorUid, id, added, removed })), [
    { action: "guest_permissions_changed", actorUid: owner.uid, id: participantId, added: ["postAnnouncements"], removed: [] },
    { action: "guest_permissions_changed", actorUid: owner.uid, id: participantId, added: ["editDetails"], removed: ["postAnnouncements"] },
  ]);

  await expectResponse(await savePermissions(event, participantId, owner, { grants: ["editDetails"] }), 200,
    { participantId, grants: ["editDetails"] });
  assert.equal((await auditEntries(event)).length, 2);

  await expectResponse(await savePermissions(event, participantId, owner, { grants: ["editDetails", "postAnnouncements"] }), 200,
    { participantId, grants: ["postAnnouncements", "editDetails"] });
  await expectResponse(await savePermissions(event, participantId, owner, { grants: [] }), 200, { participantId, grants: [] });
  const after = (await guestRef.get()).data();
  for (const field of ["uid", "membershipStatus", "blockedAt", "rsvpStatus", "waitlistPosition", "joinedAt"]) {
    assert.deepEqual(after[field], before[field]);
  }
});

test("a grant save ordered after the guest cancels is rejected", async () => {
  const [owner, guest] = await Promise.all([signIn(), signIn()]);
  const event = await createEvent(owner);
  const guestRef = await addMember(event, guest);

  const [save, cancel] = await Promise.all([
    savePermissions(event, guestRef.id, owner, { grants: ["editDetails"] }),
    fetch(`${appOrigin}/api/events/${event.id}/rsvp`, { method: "DELETE", headers: { origin: appOrigin, cookie: guest.cookie } }),
  ]);
  assert.equal(cancel.status, 204, await cancel.clone().text());
  const saved = save.status === 200;
  await expectResponse(save, saved ? 200 : 409, saved ? { participantId: guestRef.id, grants: ["editDetails"] } : { code: "stale_selection" });
  assert.equal((await auditEntries(event)).length, saved ? 1 : 0);
  assert.equal((await guestRef.get()).get("membershipStatus"), "canceled");

  await expectResponse(await savePermissions(event, guestRef.id, owner, { grants: ["postAnnouncements"] }), 409,
    { code: "stale_selection" });
  assert.deepEqual((await guestRef.get()).get("grants") ?? [], saved ? ["editDetails"] : []);
});

test("a guest who rejoins through an invite starts with standard access", async () => {
  const [owner, guest] = await Promise.all([signIn(), signIn()]);
  const event = await createEvent(owner);
  const guestRef = await addMember(event, guest);
  const invite = await createInvite(event);
  await expectResponse(await savePermissions(event, guestRef.id, owner, allGrants), 200, { participantId: guestRef.id, ...allGrants });

  assert.equal((await rsvp(event, guest, "DELETE")).status, 204);
  assert.equal((await redeem(invite, guest)).status, 200);
  assertNoGrants((await guestRef.get()).data());
  await expectResponse(await rsvp(event, guest), 200, { rsvpStatus: "confirmed" });

  const participant = (await guestRef.get()).data();
  assert.equal(participant.rsvpStatus, "confirmed");
  assertNoGrants(participant);
  await expectResponse(await readPermissions(event, guestRef.id, owner), 200, { participantId: guestRef.id, grants: [] });
});

test("a guest the owner confirms again after canceling starts with standard access", async () => {
  const [owner, guest] = await Promise.all([signIn(), signIn()]);
  const event = await createEvent(owner);
  const guestRef = await addMember(event, guest);
  await expectResponse(await savePermissions(event, guestRef.id, owner, allGrants), 200, { participantId: guestRef.id, ...allGrants });

  assert.equal((await rsvp(event, guest, "DELETE")).status, 204);
  await expectResponse(await confirmGuest(event, owner, guest), 200, { rsvpStatus: "confirmed" });
  assertNoGrants((await guestRef.get()).data());
  await expectResponse(await readPermissions(event, guestRef.id, owner), 200, { participantId: guestRef.id, grants: [] });
});

test("membership and RSVP changes that are not a rejoin keep grants", async () => {
  const [owner, guest, leaving, waiting] = await Promise.all([signIn(), signIn(), signIn(), signIn()]);
  const event = await createEvent(owner, 2);
  const guestRef = await addMember(event, guest);
  await addMember(event, leaving);
  // Grants are saved only for confirmed guests. Seed a waitlisted record directly to check that promotion writes
  // only RSVP fields.
  const waitingRef = await addMember(event, waiting, { rsvpStatus: "waitlisted", waitlistPosition: 1, grants: ["editDetails"] });
  const invite = await createInvite(event);
  await expectResponse(await savePermissions(event, guestRef.id, owner, allGrants), 200, { participantId: guestRef.id, ...allGrants });

  assert.equal((await redeem(invite, guest)).status, 200);
  await expectResponse(await confirmGuest(event, owner, guest), 200, { rsvpStatus: "confirmed" });
  await expectResponse(await rsvp(event, guest), 200, { rsvpStatus: "confirmed" });
  const participant = (await guestRef.get()).data();
  assert.deepEqual(participant.grants, allGrants.grants);
  for (const grant of allGrants.grants) assert.equal(hasEventGrant(participant, grant), true);

  assert.equal((await rsvp(event, leaving, "DELETE")).status, 204);
  const promoted = (await waitingRef.get()).data();
  assert.equal(promoted.rsvpStatus, "confirmed");
  assert.deepEqual(promoted.grants, ["editDetails"]);
  assert.equal(hasEventGrant(promoted, "editDetails"), true);
  assert.equal(hasEventGrant({ ...promoted, rsvpStatus: "waitlisted" }, "editDetails"), false);
});

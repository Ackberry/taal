import assert from "node:assert/strict";
import { createHash, randomUUID } from "node:crypto";
import process from "node:process";
import test from "node:test";
import { initializeApp } from "firebase-admin/app";
import { getFirestore, Timestamp } from "firebase-admin/firestore";
import { appOrigin, signIn } from "./emulator-session.mjs";

process.env.FIREBASE_AUTH_EMULATOR_HOST = "127.0.0.1:9099";
process.env.FIRESTORE_EMULATOR_HOST = "127.0.0.1:8080";
const app = initializeApp({ projectId: "demo-taal" });
const db = getFirestore(app);

async function createEvent(owner) {
  const event = db.collection("events").doc("test-" + randomUUID());
  await event.create({ ownerUid: owner.uid, capacity: null, name: "Private event", startAt: null });
  return event;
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

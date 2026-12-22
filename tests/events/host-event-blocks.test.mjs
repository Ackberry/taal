import assert from "node:assert/strict";
import { createHash, randomUUID } from "node:crypto";
import process from "node:process";
import test from "node:test";
import { initializeApp } from "firebase-admin/app";
import { getFirestore, Timestamp } from "firebase-admin/firestore";
import { appOrigin, signIn } from "./emulator-session.mjs";

process.env.FIRESTORE_EMULATOR_HOST = "127.0.0.1:8080";
process.env.FIREBASE_AUTH_EMULATOR_HOST = "127.0.0.1:9099";
const db = getFirestore(initializeApp({ projectId: "demo-taal" }));

function api(path, account, options = {}) {
  return fetch(`${appOrigin}/api/${path}`, {
    ...options,
    headers: { origin: appOrigin, ...(account && { cookie: account.cookie }), ...options.headers },
  });
}

function write(path, account, method, body) {
  return api(path, account, { method, headers: { "content-type": "application/json" }, body: JSON.stringify(body) });
}

const listBlocks = (event, account) => api(`host/events/${event.id}/blocks`, account);
const clearBlock = (event, account, participantId, headers) =>
  api(`host/events/${event.id}/blocks/${participantId}`, account, { method: "DELETE", headers });

async function expectError(response, status, code) {
  assert.equal(response.status, status, await response.clone().text());
  assert.equal(response.headers.get("cache-control"), "private, no-store");
  assert.equal((await response.json()).code, code);
}

async function expectCleared(response) {
  assert.equal(response.status, 204, await response.clone().text());
  assert.equal(response.headers.get("cache-control"), "private, no-store");
}

async function createEvent(t, host, capacity = null) {
  const event = db.collection("events").doc(`test-${randomUUID()}`);
  t.after(() => db.recursiveDelete(event));
  await event.create({ ownerUid: host.uid, name: "Blocks event", startAt: Timestamp.fromMillis(Date.now() + 86_400_000), capacity });
  return event;
}

function participant(event, account) {
  return event.collection("participants").doc(createHash("sha256").update(account.uid).digest("hex"));
}

async function addGuest(event, account, rsvpStatus = "confirmed") {
  const ref = participant(event, account);
  await ref.create({
    uid: account.uid, membershipStatus: "active", rsvpStatus, waitlistPosition: null, blockedAt: null, joinedAt: Timestamp.now(),
  });
  return ref;
}

// Blocks are created the way hosts create them: by removing confirmed guests while lowering capacity.
async function removeGuests(event, host, refs, capacity) {
  const response = await write(`host/events/${event.id}/capacity`, host, "PATCH", {
    capacity, removeParticipantIds: refs.map(({ id }) => id),
  });
  assert.equal(response.status, 200, await response.clone().text());
}

async function createInvite(event, host) {
  const response = await write(`host/events/${event.id}/invites`, host, "POST", { slug: "rejoin-link" });
  assert.equal(response.status, 201, await response.clone().text());
  const { slug, token } = await response.json();
  return `${slug}-${token}`;
}

test("only the event owner can list blocked accounts or clear a block", async (t) => {
  const [host, otherHost, removed, guest] = await Promise.all(Array.from({ length: 4 }, () => signIn()));
  const event = await createEvent(t, host, 2);
  const [removedRef, guestRef] = await Promise.all([addGuest(event, removed), addGuest(event, guest)]);
  await removeGuests(event, host, [removedRef], 1);
  await createEvent(t, otherHost);

  await expectError(await listBlocks(event, null), 401, "sign_in_required");
  for (const account of [otherHost, guest, removed]) {
    await expectError(await listBlocks(event, account), 404, "event_unavailable");
    await expectError(await clearBlock(event, account, removedRef.id), 404, "event_unavailable");
  }
  await expectError(await clearBlock(event, null, removedRef.id), 401, "sign_in_required");
  await expectError(await clearBlock(event, host, removedRef.id, { origin: "https://example.test" }), 403, "invalid_origin");
  for (const eventId of [`test-${randomUUID()}`, "Bad_ID"]) {
    await expectError(await listBlocks({ id: eventId }, host), 404, "event_unavailable");
    await expectError(await clearBlock({ id: eventId }, host, removedRef.id), 404, "event_unavailable");
  }
  assert.ok((await removedRef.get()).get("blockedAt") instanceof Timestamp, "refused clears leave the block");

  const response = await listBlocks(event, host);
  assert.equal(response.status, 200);
  assert.equal(response.headers.get("cache-control"), "private, no-store");
  const body = await response.json();
  assert.equal(body.name, "Blocks event");
  assert.equal(body.blockedGuests.length, 1);
  const [blocked] = body.blockedGuests;
  assert.deepEqual(Object.keys(blocked).sort(), ["blockedAt", "label", "participantId"]);
  assert.equal(blocked.participantId, removedRef.id);
  assert.equal(blocked.label, removed.email);
  assert.ok(!Number.isNaN(Date.parse(blocked.blockedAt)));
  assert.doesNotMatch(JSON.stringify(body), new RegExp(`${removed.uid}|${guest.uid}|${guest.email}`));

  // Accounts that are not blocked cannot be cleared.
  for (const participantId of [guestRef.id, "a".repeat(64), "not-a-participant"]) {
    await expectError(await clearBlock(event, host, participantId), 404, "block_unavailable");
  }

  const page = await fetch(`${appOrigin}/host/events/${event.id}/blocks`, { headers: { cookie: otherHost.cookie } });
  assert.equal(page.status, 404);
  const ownerPage = await fetch(`${appOrigin}/host/events/${event.id}/blocks`, { headers: { cookie: host.cookie } });
  assert.equal(ownerPage.status, 200);
  assert.match(await ownerPage.text(), new RegExp(`Clear block for ${removed.email.replace(/[.]/g, "\\.")}`));
});

test("clearing restores eligibility only, and the guest rejoins through a live invite", async (t) => {
  const [host, removed, stillBlocked, kept] = await Promise.all(Array.from({ length: 4 }, () => signIn()));
  const event = await createEvent(t, host, 3);
  const [removedRef, blockedRef] = await Promise.all([addGuest(event, removed), addGuest(event, stillBlocked), addGuest(event, kept)]);
  await removeGuests(event, host, [removedRef, blockedRef], 1);
  const invite = await createInvite(event, host);
  const redeem = (account) => write("invites/redeem", account, "POST", { invite });
  assert.equal((await redeem(removed)).status, 404);

  const before = (await removedRef.get()).data();
  await expectCleared(await clearBlock(event, host, removedRef.id));
  const cleared = (await removedRef.get()).data();
  assert.deepEqual(cleared, { ...before, blockedAt: null }, "only the block changes");
  assert.equal(cleared.membershipStatus, "removed");
  assert.equal(cleared.rsvpStatus, "none");
  // Repeating a clear is safe.
  await expectCleared(await clearBlock(event, host, removedRef.id));

  // Clearing grants no access by itself.
  assert.equal((await api(`events/${event.id}`, removed)).status, 404);
  assert.equal((await api(`events/${event.id}/rsvp`, removed, { method: "POST" })).status, 404);

  // The other block stays in effect.
  assert.ok((await blockedRef.get()).get("blockedAt") instanceof Timestamp);
  assert.equal((await redeem(stillBlocked)).status, 404);
  const listed = await (await listBlocks(event, host)).json();
  assert.deepEqual(listed.blockedGuests.map(({ participantId }) => participantId), [blockedRef.id]);

  // A live invite restores standard membership, then the RSVP follows the usual capacity rules.
  assert.equal((await redeem(removed)).status, 200);
  const rejoined = (await removedRef.get()).data();
  assert.equal(rejoined.membershipStatus, "active");
  assert.equal(rejoined.rsvpStatus, "none");
  assert.equal(rejoined.blockedAt, null);
  assert.ok(rejoined.joinedAt.toMillis() > before.joinedAt.toMillis());
  const rsvp = await api(`events/${event.id}/rsvp`, removed, { method: "POST" });
  assert.equal(rsvp.status, 200);
  assert.deepEqual(await rsvp.json(), { rsvpStatus: "waitlisted" }, "the event is still full at capacity 1");
});

test("concurrent clears of one block both succeed and leave a single cleared record", async (t) => {
  const [host, removed, kept] = await Promise.all(Array.from({ length: 3 }, () => signIn()));
  const event = await createEvent(t, host, 2);
  const [removedRef] = await Promise.all([addGuest(event, removed), addGuest(event, kept)]);
  await removeGuests(event, host, [removedRef], 1);

  const responses = await Promise.all(Array.from({ length: 3 }, () => clearBlock(event, host, removedRef.id)));
  for (const response of responses) await expectCleared(response);
  const record = (await removedRef.get()).data();
  assert.equal(record.blockedAt, null);
  assert.equal(record.membershipStatus, "removed");
});

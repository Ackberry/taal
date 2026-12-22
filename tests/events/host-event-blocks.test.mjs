import assert from "node:assert/strict";
import { createHash, randomBytes, randomUUID } from "node:crypto";
import process from "node:process";
import test from "node:test";
import { setTimeout as delay } from "node:timers/promises";
import { URL } from "node:url";
import { initializeApp } from "firebase-admin/app";
import { getAuth } from "firebase-admin/auth";
import { getFirestore, Timestamp } from "firebase-admin/firestore";
import { appOrigin, signIn, signInByPhone } from "./emulator-session.mjs";

process.env.FIRESTORE_EMULATOR_HOST = "127.0.0.1:8080";
process.env.FIREBASE_AUTH_EMULATOR_HOST = "127.0.0.1:9099";
const app = initializeApp({ projectId: "demo-taal" });
const db = getFirestore(app);
const auth = getAuth(app);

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
// The block time the owner's list would show. A participant without a block gets a time from the past.
async function listedBlockedAt(event, participantId) {
  const snapshot = /^[0-9a-f]{64}$/.test(participantId)
    ? await db.collection("events").doc(event.id).collection("participants").doc(participantId).get()
    : null;
  return snapshot?.get("blockedAt")?.toDate().toISOString() ?? "2020-01-01T00:00:00.000Z";
}

const clearBlock = async (event, account, participantId, headers, blockedAt) =>
  api(`host/events/${event.id}/blocks/${participantId}?blockedAt=${encodeURIComponent(
    blockedAt ?? await listedBlockedAt(event, participantId))}`, account, { method: "DELETE", headers });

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

async function seedInvite(t, event, { expiresAt = Date.now() + 60_000, disabledAt = null } = {}) {
  const token = randomBytes(32).toString("base64url");
  const ref = db.collection("eventInvites").doc(token);
  t.after(() => ref.delete());
  await ref.create({
    eventId: event.id, slug: "seeded-link", createdAt: Timestamp.now(), expiresAt: Timestamp.fromMillis(expiresAt),
    expirationMode: "manual", disabledAt,
  });
  return `seeded-link-${token}`;
}

const redeem = (account, invite) => write("invites/redeem", account, "POST", { invite });

test("guests, other hosts, and signed-out visitors cannot open the blocks page", async (t) => {
  const [host, otherHost, guest, removed] = await Promise.all(Array.from({ length: 4 }, () => signIn()));
  const event = await createEvent(t, host, 2);
  const [removedRef] = await Promise.all([addGuest(event, removed), addGuest(event, guest)]);
  await removeGuests(event, host, [removedRef], 1);

  for (const account of [otherHost, guest, removed]) {
    const page = await fetch(`${appOrigin}/host/events/${event.id}/blocks`, { headers: { cookie: account.cookie } });
    assert.equal(page.status, 404);
    const html = await page.text();
    assert.equal(html.includes(removed.email), false);
    assert.equal(html.includes("Clear block"), false);
  }
  const signedOut = await fetch(`${appOrigin}/host/events/${event.id}/blocks`, { redirect: "manual" });
  assert.equal(signedOut.status, 307);
  assert.equal(new URL(signedOut.headers.get("location"), appOrigin).pathname, "/");
  assert.equal((await fetch(`${appOrigin}/host/events/Bad_ID/blocks`, { headers: { cookie: host.cookie } })).status, 404);
});

test("malformed participant IDs are refused without touching any block", async (t) => {
  const [host, removed] = await Promise.all([signIn(), signIn()]);
  const event = await createEvent(t, host, 2);
  const [removedRef] = await Promise.all([addGuest(event, removed), addGuest(event, await signIn())]);
  await removeGuests(event, host, [removedRef], 1);
  const before = (await removedRef.get()).data();

  for (const participantId of [
    removedRef.id.toUpperCase(), removedRef.id.slice(1), `${removedRef.id}0`, `${removedRef.id.slice(0, 63)}g`,
    encodeURIComponent(`../${removedRef.id}`), encodeURIComponent(`${removedRef.id}/x`), "%00", removed.uid,
  ]) {
    const response = await clearBlock(event, host, participantId);
    assert.ok([400, 404].includes(response.status), `${participantId}: ${response.status}`);
    assert.equal(response.headers.get("cache-control") ?? "private, no-store", "private, no-store");
  }
  assert.deepEqual((await removedRef.get()).data(), before);
});

test("clearing one block leaves other blocks, guests, and the event unchanged", async (t) => {
  const [host, first, second, third, kept, waiting] = await Promise.all(Array.from({ length: 6 }, () => signIn()));
  const event = await createEvent(t, host, 4);
  const refs = await Promise.all([first, second, third, kept].map((account) => addGuest(event, account)));
  const waitingRef = participant(event, waiting);
  await waitingRef.create({
    uid: waiting.uid, membershipStatus: "active", rsvpStatus: "waitlisted", waitlistPosition: 7, blockedAt: null,
    joinedAt: Timestamp.now(),
  });
  // Separate removals give distinct block times, so the list order is checked.
  await removeGuests(event, host, [refs[0]], 3);
  await removeGuests(event, host, [refs[1]], 2);
  await removeGuests(event, host, [refs[2]], 1);
  const snapshot = async () => Object.fromEntries((await event.collection("participants").get()).docs.map((doc) => [doc.id, doc.data()]));
  const before = await snapshot();
  const eventBefore = (await event.get()).data();

  const listed = await (await listBlocks(event, host)).json();
  assert.deepEqual(listed.blockedGuests.map(({ participantId }) => participantId), [refs[2].id, refs[1].id, refs[0].id]);

  await expectCleared(await clearBlock(event, host, refs[1].id));
  const after = await snapshot();
  assert.deepEqual(after, { ...before, [refs[1].id]: { ...before[refs[1].id], blockedAt: null } });
  assert.deepEqual((await event.get()).data(), eventBefore);
  const relisted = await (await listBlocks(event, host)).json();
  assert.deepEqual(relisted.blockedGuests.map(({ participantId }) => participantId), [refs[2].id, refs[0].id]);
  assert.equal(after[waitingRef.id].rsvpStatus, "waitlisted");
});

test("the list shows only the documented label and never account IDs or private contacts", async (t) => {
  const host = await signIn();
  const [phone, unverified, google] = await Promise.all([signInByPhone(), signIn(), signIn()]);
  const event = await createEvent(t, host, 3);
  const contact = db.collection("guestContacts").doc(phone.uid);
  t.after(() => contact.delete());
  await contact.set({ contactEmail: "private-contact@example.test" });
  await auth.updateUser(unverified.uid, { emailVerified: false });
  const refs = await Promise.all([phone, unverified, google].map((account) => addGuest(event, account)));
  await removeGuests(event, host, refs, 1);

  const response = await listBlocks(event, host);
  const text = await response.text();
  const { blockedGuests } = JSON.parse(text);
  const labels = Object.fromEntries(blockedGuests.map(({ participantId, label }) => [participantId, label]));
  assert.deepEqual(Object.keys(labels).sort(), refs.map(({ id }) => id).sort());
  assert.equal(labels[refs[0].id], phone.formattedPhone.replace(/\D/g, "").replace(/^/, "+1"));
  assert.equal(labels[refs[1].id], `Guest ${refs[1].id.slice(0, 8)}`, "an unverified email is not shown");
  assert.equal(labels[refs[2].id], google.email);
  for (const secret of [phone.uid, unverified.uid, google.uid, unverified.email, "private-contact@example.test", host.uid]) {
    assert.equal(text.includes(secret), false, secret);
  }
  for (const guest of blockedGuests) assert.deepEqual(Object.keys(guest).sort(), ["blockedAt", "label", "participantId"]);
});

test("a cleared guest cannot rejoin with an expired or disabled invite", async (t) => {
  const [host, removed] = await Promise.all([signIn(), signIn()]);
  const event = await createEvent(t, host, 2);
  const [removedRef] = await Promise.all([addGuest(event, removed), addGuest(event, await signIn())]);
  await removeGuests(event, host, [removedRef], 1);
  await expectCleared(await clearBlock(event, host, removedRef.id));
  const cleared = (await removedRef.get()).data();

  for (const invite of [
    await seedInvite(t, event, { expiresAt: Date.now() - 1 }),
    await seedInvite(t, event, { disabledAt: Timestamp.now() }),
  ]) {
    assert.equal((await redeem(removed, invite)).status, 404);
  }
  assert.deepEqual((await removedRef.get()).data(), cleared);
  assert.equal((await api(`events/${event.id}`, removed)).status, 404);
  assert.equal((await api(`events/${event.id}/rsvp`, removed, { method: "POST" })).status, 404);
});

test("a clear racing a removal of the same guest never undoes the new block", async (t) => {
  const host = await signIn();
  const guests = await Promise.all(Array.from({ length: 4 }, () => signIn()));
  const outcomes = [];
  for (const guest of guests) {
    const event = await createEvent(t, host, 2);
    const [guestRef] = await Promise.all([addGuest(event, guest), addGuest(event, await signIn())]);
    const [removal, clear] = await Promise.all([
      write(`host/events/${event.id}/capacity`, host, "PATCH", { capacity: 1, removeParticipantIds: [guestRef.id] }),
      clearBlock(event, host, guestRef.id, undefined, "2020-01-01T00:00:00.000Z"),
    ]);
    assert.equal(removal.status, 200, await removal.clone().text());
    const record = (await guestRef.get()).data();
    assert.equal(record.membershipStatus, "removed");
    assert.equal(record.rsvpStatus, "none");
    // Before the removal the guest has no block; after it, the block is newer than the one listed.
    await expectError(clear, clear.status === 409 ? 409 : 404, clear.status === 409 ? "block_changed" : "block_unavailable");
    assert.ok(record.blockedAt instanceof Timestamp, "the new block stands");
    outcomes.push(clear.status);
  }
  assert.ok(outcomes.length === guests.length);
});

test("a rejoining guest follows capacity and joins the back of the waitlist", async (t) => {
  const [host, removed, kept, waiting] = await Promise.all(Array.from({ length: 4 }, () => signIn()));
  const event = await createEvent(t, host, 2);
  const [removedRef, keptRef] = await Promise.all([addGuest(event, removed), addGuest(event, kept)]);
  await removeGuests(event, host, [removedRef], 1);
  const waitingRef = participant(event, waiting);
  await waitingRef.create({
    uid: waiting.uid, membershipStatus: "active", rsvpStatus: "waitlisted", waitlistPosition: 1, blockedAt: null,
    joinedAt: Timestamp.now(),
  });
  await expectCleared(await clearBlock(event, host, removedRef.id));
  const invite = await seedInvite(t, event);

  assert.equal((await redeem(removed, invite)).status, 200);
  const rsvp = await api(`events/${event.id}/rsvp`, removed, { method: "POST" });
  assert.deepEqual(await rsvp.json(), { rsvpStatus: "waitlisted" });
  assert.ok((await removedRef.get()).get("waitlistPosition") > 1, "behind the guest already waiting");

  // The next open spot goes to the guest who was already waiting.
  assert.equal((await api(`events/${event.id}/rsvp`, kept, { method: "DELETE" })).status, 204);
  assert.equal((await waitingRef.get()).get("rsvpStatus"), "confirmed");
  assert.equal((await removedRef.get()).get("rsvpStatus"), "waitlisted");
  assert.equal((await keptRef.get()).get("membershipStatus"), "canceled");

  // A host can also add the cleared guest directly, but only within capacity.
  const [other, otherRemoved] = await Promise.all([signIn(), signIn()]);
  const second = await createEvent(t, host, 2);
  const [otherRemovedRef] = await Promise.all([addGuest(second, otherRemoved), addGuest(second, other)]);
  await removeGuests(second, host, [otherRemovedRef], 1);
  await expectCleared(await clearBlock(second, host, otherRemovedRef.id));
  const confirm = () => write(`host/events/${second.id}/guests`, host, "POST", { signIn: otherRemoved.email });
  const full = await confirm();
  assert.equal(full.status, 409, await full.clone().text());
  assert.equal((await full.json()).code, "capacity_reached");
  assert.equal((await otherRemovedRef.get()).get("membershipStatus"), "removed");
  assert.equal((await write(`host/events/${second.id}/capacity`, host, "PATCH", { capacity: 2 })).status, 200);
  const added = await confirm();
  assert.equal(added.status, 200, await added.clone().text());
  assert.equal((await otherRemovedRef.get()).get("rsvpStatus"), "confirmed");
  assert.equal((await otherRemovedRef.get()).get("membershipStatus"), "active");
});

test("a clear from a stale list does not undo a newer block, and needs the listed block time", async (t) => {
  const host = await signIn();
  const guest = await signIn();
  const event = await createEvent(t, host, 2);
  const [guestRef] = await Promise.all([addGuest(event, guest), addGuest(event, await signIn())]);
  // Removals only apply when lowering capacity below the confirmed count, so each removal sets it to 1.
  const remove = () => write(`host/events/${event.id}/capacity`, host, "PATCH", { capacity: 1, removeParticipantIds: [guestRef.id] });

  assert.equal((await remove()).status, 200);
  const [listed] = (await (await listBlocks(event, host)).json()).blockedGuests;
  assert.equal(listed.participantId, guestRef.id);

  // The block is cleared, the guest rejoins, and the host removes them again before the list refreshes.
  await expectCleared(await clearBlock(event, host, guestRef.id, undefined, listed.blockedAt));
  await guestRef.update({ membershipStatus: "active", rsvpStatus: "confirmed" });
  await delay(5);
  assert.equal((await remove()).status, 200);
  const newer = (await guestRef.get()).get("blockedAt");
  assert.notEqual(newer.toDate().toISOString(), listed.blockedAt);

  await expectError(await clearBlock(event, host, guestRef.id, undefined, listed.blockedAt), 409, "block_changed");
  assert.ok((await guestRef.get()).get("blockedAt").isEqual(newer), "the newer block stands");

  for (const blockedAt of ["", "yesterday", "2026-01-01", "2026-01-01T00:00:00Z"]) {
    await expectError(await clearBlock(event, host, guestRef.id, undefined, blockedAt), 400, "invalid_input");
  }
  const missing = await api(`host/events/${event.id}/blocks/${guestRef.id}`, host, { method: "DELETE" });
  await expectError(missing, 400, "invalid_input");
  assert.ok((await guestRef.get()).get("blockedAt").isEqual(newer));

  await expectCleared(await clearBlock(event, host, guestRef.id, undefined, newer.toDate().toISOString()));
});

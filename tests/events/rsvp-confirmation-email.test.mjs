import assert from "node:assert/strict";
import { createHash, randomBytes, randomUUID } from "node:crypto";
import process from "node:process";
import test from "node:test";
import { initializeApp } from "firebase-admin/app";
import { getFirestore, Timestamp } from "firebase-admin/firestore";
import { appOrigin, signIn } from "./emulator-session.mjs";

process.env.FIRESTORE_EMULATOR_HOST = "127.0.0.1:8080";
process.env.FIREBASE_AUTH_EMULATOR_HOST = "127.0.0.1:9099";
const db = getFirestore(initializeApp({ projectId: "demo-taal" }));
const batches = db.collection("eventEmailBatches");

async function createEvent(t, owner, capacity = null) {
  const event = db.collection("events").doc(`test-${randomUUID()}`);
  await event.create({
    ownerUid: owner.uid,
    name: "Test event",
    capacity,
    startAt: Timestamp.fromMillis(Date.now() + 86_400_000),
    privateDetails: { location: "Private location" },
  });
  t.after(async () => {
    for (const doc of (await batches.where("eventId", "==", event.id).get()).docs) await doc.ref.delete();
    await db.recursiveDelete(event);
  });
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

function request(path, account, method, body) {
  return fetch(`${appOrigin}/api/${path}`, {
    method,
    headers: {
      origin: appOrigin,
      ...(body && { "content-type": "application/json" }),
      ...(account && { cookie: account.cookie }),
    },
    ...(body && { body: JSON.stringify(body) }),
  });
}

async function expectStatus(response, status) {
  assert.equal(response.status, status, await response.clone().text());
  return response.json().catch(() => null);
}

const rsvp = (event, guest) => request(`events/${event.id}/rsvp`, guest, "POST");
const cancel = (event, guest) => request(`events/${event.id}/rsvp`, guest, "DELETE");
const addGuest = (event, host, guest) => request(`host/events/${event.id}/guests`, host, "POST", { signIn: guest.email });
const changeCapacity = (event, host, capacity) => request(`host/events/${event.id}/capacity`, host, "PATCH", { capacity });

async function confirmationBatches(event) {
  const snapshot = await batches.where("eventId", "==", event.id).get();
  return snapshot.docs.filter((doc) => doc.get("kind") === "rsvp-confirmation");
}

// Maps each participant ID to the number of confirmation records that name them.
async function confirmationCounts(event) {
  const counts = {};
  for (const batch of await confirmationBatches(event)) {
    for (const { participantId } of batch.get("recipients")) counts[participantId] = (counts[participantId] ?? 0) + 1;
  }
  return counts;
}

async function expectConfirmations(event, refs) {
  assert.deepEqual(await confirmationCounts(event), Object.fromEntries(refs.map(({ id }) => [id, 1])));
}

test("a direct confirmation records one confirmation email without private details", async (t) => {
  const [host, guest] = await Promise.all([signIn(), signIn()]);
  const event = await createEvent(t, host);
  const member = await addMember(event, guest);

  assert.deepEqual(await expectStatus(await rsvp(event, guest), 200), { rsvpStatus: "confirmed" });
  const [batch, ...extra] = await confirmationBatches(event);
  assert.equal(extra.length, 0);
  const joinedAt = (await member.get()).get("joinedAt");
  const { createdAt, recipients, ...fields } = batch.data();
  assert.ok(createdAt instanceof Timestamp);
  assert.deepEqual(fields, { kind: "rsvp-confirmation", eventId: event.id, state: "pending" });
  assert.deepEqual(recipients.map((recipient) => ({ ...recipient, joinedAt: recipient.joinedAt.toMillis() })),
    [{ participantId: member.id, uid: guest.uid, joinedAt: joinedAt.toMillis() }]);
  assert.doesNotMatch(JSON.stringify(batch.data()), /Private location|Test event|@example\.test/);

  // Repeat submissions return the saved outcome without another record.
  for (let index = 0; index < 2; index++) {
    assert.deepEqual(await expectStatus(await rsvp(event, guest), 200), { rsvpStatus: "confirmed" });
  }
  await expectConfirmations(event, [member]);
});

test("waitlisted RSVPs record nothing until a cancellation promotes them", async (t) => {
  const [host, first, second, third] = await Promise.all([signIn(), signIn(), signIn(), signIn()]);
  const event = await createEvent(t, host, 1);
  const [firstRef, secondRef, thirdRef] = await Promise.all([
    addMember(event, first), addMember(event, second), addMember(event, third),
  ]);

  assert.deepEqual(await expectStatus(await rsvp(event, first), 200), { rsvpStatus: "confirmed" });
  assert.deepEqual(await expectStatus(await rsvp(event, second), 200), { rsvpStatus: "waitlisted" });
  assert.deepEqual(await expectStatus(await rsvp(event, third), 200), { rsvpStatus: "waitlisted" });
  assert.deepEqual(await expectStatus(await rsvp(event, second), 200), { rsvpStatus: "waitlisted" });
  await expectConfirmations(event, [firstRef]);

  // A waitlisted guest canceling frees no spot and confirms nobody.
  await expectStatus(await cancel(event, third), 204);
  await expectConfirmations(event, [firstRef]);

  await expectStatus(await cancel(event, first), 204);
  assert.equal((await secondRef.get()).get("rsvpStatus"), "confirmed");
  await expectConfirmations(event, [firstRef, secondRef]);
  assert.equal((await thirdRef.get()).get("rsvpStatus"), "none");
});

test("raising or removing the capacity records one email per promoted guest", async (t) => {
  const [host, outsider, ...guests] = await Promise.all(Array.from({ length: 6 }, () => signIn()));
  const event = await createEvent(t, host, 1);
  const refs = [];
  for (const guest of guests) {
    refs.push(await addMember(event, guest));
    await expectStatus(await rsvp(event, guest), 200);
  }
  await expectConfirmations(event, refs.slice(0, 1));

  // Only the owner can change capacity, so nobody else can trigger promotions.
  assert.equal((await changeCapacity(event, outsider, 10)).status, 404);
  await expectConfirmations(event, refs.slice(0, 1));

  assert.deepEqual(await expectStatus(await changeCapacity(event, host, 3), 200),
    { capacity: 3, promotedCount: 2, removedCount: 0 });
  await expectConfirmations(event, refs.slice(0, 3));
  // Repeating the same capacity promotes nobody new.
  assert.equal((await expectStatus(await changeCapacity(event, host, 3), 200)).promotedCount, 0);
  await expectConfirmations(event, refs.slice(0, 3));

  assert.equal((await expectStatus(await changeCapacity(event, host, null), 200)).promotedCount, 1);
  await expectConfirmations(event, refs);
  const promotions = (await confirmationBatches(event)).map((batch) => batch.get("recipients").length).sort();
  assert.deepEqual(promotions, [1, 1, 2]);
  assert.equal((await batches.where("eventId", "==", event.id).where("kind", "==", "event-update").get()).size, 0);
});

test("a capacity change promoting more than one batch splits the recipients", async (t) => {
  const host = await signIn();
  const event = await createEvent(t, host, 1);
  const seed = db.batch();
  const joinedAt = Timestamp.now();
  const refs = Array.from({ length: 105 }, (_, index) => {
    const ref = participant(event, `waitlisted-${index}`);
    seed.create(ref, {
      uid: `waitlisted-${index}`, membershipStatus: "active", blockedAt: null,
      rsvpStatus: "waitlisted", waitlistPosition: index + 1, joinedAt,
    });
    return ref;
  });
  await seed.commit();
  await event.update({ capacity: 0 });

  assert.equal((await expectStatus(await changeCapacity(event, host, 200), 200)).promotedCount, 105);
  const sizes = (await confirmationBatches(event)).map((batch) => batch.get("recipients").length).sort((a, b) => a - b);
  assert.deepEqual(sizes, [5, 100]);
  await expectConfirmations(event, refs);
});

test("a host's manual addition records one email for each guest it confirms", async (t) => {
  const [host, outsider, newcomer, redeemed, ahead, waiting] = await Promise.all(Array.from({ length: 6 }, () => signIn()));
  const event = await createEvent(t, host);

  // Only the owner can add guests.
  assert.equal((await addGuest(event, outsider, newcomer)).status, 404);
  assert.deepEqual(await confirmationCounts(event), {});

  // A guest with no membership becomes confirmed, and a repeat addition records nothing more.
  await expectStatus(await addGuest(event, host, newcomer), 200);
  await expectStatus(await addGuest(event, host, newcomer), 200);
  const newcomerRef = participant(event, newcomer.uid);
  await expectConfirmations(event, [newcomerRef]);

  // A guest who redeemed an invite without RSVPing keeps their membership start.
  const redeemedRef = await addMember(event, redeemed);
  const joinedAt = (await redeemedRef.get()).get("joinedAt");
  await expectStatus(await addGuest(event, host, redeemed), 200);
  assert.equal((await redeemedRef.get()).get("joinedAt").toMillis(), joinedAt.toMillis());
  const redeemedBatches = (await confirmationBatches(event)).flatMap((batch) => batch.get("recipients"))
    .filter(({ participantId }) => participantId === redeemedRef.id);
  assert.deepEqual(redeemedBatches.map((recipient) => recipient.joinedAt.toMillis()), [joinedAt.toMillis()]);
  await expectConfirmations(event, [newcomerRef, redeemedRef]);

  // Confirming a waitlisted guest also confirms everyone ahead of them in the queue.
  const aheadRef = await addMember(event, ahead, { rsvpStatus: "waitlisted", waitlistPosition: 1 });
  const waitingRef = await addMember(event, waiting, { rsvpStatus: "waitlisted", waitlistPosition: 2 });
  // Two open spots: the guest ahead takes one and the selected guest takes the other.
  await event.update({ capacity: 4 });
  await expectStatus(await addGuest(event, host, waiting), 200);
  assert.equal((await aheadRef.get()).get("rsvpStatus"), "confirmed");
  assert.equal((await waitingRef.get()).get("rsvpStatus"), "confirmed");
  await expectConfirmations(event, [newcomerRef, redeemedRef, aheadRef, waitingRef]);
  await expectStatus(await addGuest(event, host, waiting), 200);
  await expectConfirmations(event, [newcomerRef, redeemedRef, aheadRef, waitingRef]);
});

test("a guest who cancels and rejoins gets a new confirmation for the new membership", async (t) => {
  const [host, guest] = await Promise.all([signIn(), signIn()]);
  const event = await createEvent(t, host);
  const token = randomBytes(32).toString("base64url");
  const invite = db.collection("eventInvites").doc(token);
  t.after(() => invite.delete());
  await invite.create({
    eventId: event.id, slug: "rejoin-party", createdAt: Timestamp.now(),
    expiresAt: Timestamp.fromMillis(Date.now() + 60_000), expirationMode: "manual", disabledAt: null,
  });
  const redeem = () => request("invites/redeem", guest, "POST", { invite: `rejoin-party-${token}` });

  await expectStatus(await redeem(), 200);
  const ref = participant(event, guest.uid);
  const firstJoinedAt = (await ref.get()).get("joinedAt");
  await expectStatus(await rsvp(event, guest), 200);
  await expectStatus(await cancel(event, guest), 204);
  await expectStatus(await redeem(), 200);
  const secondJoinedAt = (await ref.get()).get("joinedAt");
  assert.notEqual(secondJoinedAt.toMillis(), firstJoinedAt.toMillis());
  await expectStatus(await rsvp(event, guest), 200);

  const confirmations = await confirmationBatches(event);
  assert.equal(new Set(confirmations.map(({ id }) => id)).size, 2);
  assert.deepEqual(confirmations.flatMap((batch) => batch.get("recipients"))
    .map(({ participantId, joinedAt }) => `${participantId}-${joinedAt.toMillis()}`).sort(), [
    `${ref.id}-${firstJoinedAt.toMillis()}`,
    `${ref.id}-${secondJoinedAt.toMillis()}`,
  ].sort());
});

test("a rejoin with an unchanged membership start still confirms the guest", async (t) => {
  const [host, guest] = await Promise.all([signIn(), signIn()]);
  const event = await createEvent(t, host);
  const joinedAt = Timestamp.now();
  const ref = await addMember(event, guest, { joinedAt });
  await expectStatus(await rsvp(event, guest), 200);
  await expectStatus(await cancel(event, guest), 204);

  // Simulate a rejoin in the same millisecond as the previous membership start.
  await ref.update({ membershipStatus: "active", rsvpStatus: "none", waitlistPosition: null, joinedAt });
  assert.deepEqual(await expectStatus(await rsvp(event, guest), 200), { rsvpStatus: "confirmed" });
  assert.deepEqual(await confirmationCounts(event), { [ref.id]: 2 });
});

test("concurrent RSVPs record one confirmation per confirmed guest", async (t) => {
  const [host, first, second, repeater] = await Promise.all(Array.from({ length: 4 }, () => signIn()));
  const event = await createEvent(t, host, 1);
  const refs = await Promise.all([addMember(event, first), addMember(event, second)]);
  const outcomes = await Promise.all([first, second].map(async (guest) => (await expectStatus(await rsvp(event, guest), 200)).rsvpStatus));
  assert.deepEqual([...outcomes].sort(), ["confirmed", "waitlisted"]);
  await expectConfirmations(event, refs.filter((_, index) => outcomes[index] === "confirmed"));

  const openEvent = await createEvent(t, host);
  const repeaterRef = await addMember(openEvent, repeater);
  const repeated = await Promise.all(Array.from({ length: 5 }, async () => (
    await expectStatus(await rsvp(openEvent, repeater), 200)
  ).rsvpStatus));
  assert.deepEqual(repeated, Array(5).fill("confirmed"));
  await expectConfirmations(openEvent, [repeaterRef]);
});

test("a guest RSVP racing a host's manual addition records one confirmation", async (t) => {
  const [host, guest] = await Promise.all([signIn(), signIn()]);
  const event = await createEvent(t, host);
  const ref = await addMember(event, guest);
  await Promise.all([
    rsvp(event, guest).then((response) => expectStatus(response, 200)),
    addGuest(event, host, guest).then((response) => expectStatus(response, 200)),
  ]);
  assert.equal((await ref.get()).get("rsvpStatus"), "confirmed");
  await expectConfirmations(event, [ref]);
});

test("a guest who joined two events at the same instant is confirmed in both", async (t) => {
  const [host, guest] = await Promise.all([signIn(), signIn()]);
  const [first, second] = await Promise.all([createEvent(t, host), createEvent(t, host)]);
  const joinedAt = Timestamp.now();
  const refs = await Promise.all([first, second].map((event) => addMember(event, guest, { joinedAt })));

  for (const event of [first, second]) {
    assert.deepEqual(await expectStatus(await rsvp(event, guest), 200), { rsvpStatus: "confirmed" });
  }
  await expectConfirmations(first, refs.slice(0, 1));
  await expectConfirmations(second, refs.slice(1));
});

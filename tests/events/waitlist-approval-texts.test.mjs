import assert from "node:assert/strict";
import { createHash, randomUUID } from "node:crypto";
import process from "node:process";
import test from "node:test";
import { initializeApp } from "firebase-admin/app";
import { getFirestore, Timestamp } from "firebase-admin/firestore";
import { appOrigin, signIn, signInByPhone } from "./emulator-session.mjs";

process.env.FIRESTORE_EMULATOR_HOST = "127.0.0.1:8080";
process.env.FIREBASE_AUTH_EMULATOR_HOST = "127.0.0.1:9099";
const db = getFirestore(initializeApp({ projectId: "demo-taal" }));
const deliveries = db.collection("smsDeliveries");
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
    for (const collection of [deliveries, batches]) {
      for (const doc of (await collection.where("eventId", "==", event.id).get()).docs) await doc.ref.delete();
    }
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
const changeCapacity = (event, host, capacity, removeParticipantIds) => request(
  `host/events/${event.id}/capacity`, host, "PATCH", { capacity, ...(removeParticipantIds && { removeParticipantIds }) },
);

async function texts(event) {
  return (await deliveries.where("eventId", "==", event.id).get()).docs;
}

// Maps each participant ID to the number of approval texts recorded for them.
async function textCounts(event) {
  const counts = {};
  for (const doc of await texts(event)) {
    const { participantId } = doc.get("recipient");
    counts[participantId] = (counts[participantId] ?? 0) + 1;
  }
  return counts;
}

async function expectTexts(event, refs) {
  assert.deepEqual(await textCounts(event), Object.fromEntries(refs.map(({ id }) => [id, 1])));
}

async function emailRecipients(event) {
  const snapshot = await batches.where("eventId", "==", event.id).get();
  return snapshot.docs.filter((doc) => doc.get("kind") === "rsvp-confirmation")
    .flatMap((doc) => doc.get("recipients").map(({ participantId }) => participantId)).sort();
}

test("a cancellation texts the promoted phone guest once, with no contact or private details stored", async (t) => {
  const [host, first, third] = await Promise.all([signIn(), signIn(), signIn()]);
  const second = await signInByPhone();
  const event = await createEvent(t, host, 1);
  const [firstRef, secondRef, thirdRef] = await Promise.all([
    addMember(event, first), addMember(event, second), addMember(event, third),
  ]);

  // A direct confirmation records an email but no text; waitlisted and repeat RSVPs record nothing.
  assert.deepEqual(await expectStatus(await rsvp(event, first), 200), { rsvpStatus: "confirmed" });
  assert.deepEqual(await expectStatus(await rsvp(event, second), 200), { rsvpStatus: "waitlisted" });
  assert.deepEqual(await expectStatus(await rsvp(event, third), 200), { rsvpStatus: "waitlisted" });
  for (const guest of [first, second]) await expectStatus(await rsvp(event, guest), 200);
  assert.deepEqual(await emailRecipients(event), [firstRef.id]);
  await expectTexts(event, []);

  // A waitlisted guest canceling frees no spot.
  await expectStatus(await cancel(event, third), 204);
  await expectTexts(event, []);

  await expectStatus(await cancel(event, first), 204);
  assert.equal((await secondRef.get()).get("rsvpStatus"), "confirmed");
  await expectTexts(event, [secondRef]);
  // A repeat cancellation of a canceled membership promotes nobody.
  await expectStatus(await cancel(event, first), 204);
  await expectTexts(event, [secondRef]);
  assert.equal((await thirdRef.get()).get("rsvpStatus"), "none");

  const [delivery] = await texts(event);
  const { createdAt, recipient, ...fields } = delivery.data();
  assert.ok(createdAt instanceof Timestamp);
  assert.deepEqual(fields, { kind: "waitlist-approval", eventId: event.id, state: "queued" });
  assert.deepEqual({ ...recipient, joinedAt: recipient.joinedAt.toMillis() }, {
    participantId: secondRef.id, uid: second.uid, joinedAt: (await secondRef.get()).get("joinedAt").toMillis(),
  });
  assert.doesNotMatch(JSON.stringify(delivery.data()), /Private location|Test event|@example\.test|\+1|202555|555-/);
});

test("an RSVP that promotes waitlisted guests ahead of the submitter texts only them", async (t) => {
  const [host, first, second, third] = await Promise.all(Array.from({ length: 4 }, () => signIn()));
  const event = await createEvent(t, host, 1);
  const [, secondRef, thirdRef] = await Promise.all([addMember(event, first), addMember(event, second), addMember(event, third)]);
  await expectStatus(await rsvp(event, first), 200);
  await expectStatus(await rsvp(event, second), 200);

  // Open spots that appeared without a promotion are filled from the queue before the new RSVP.
  await event.update({ capacity: 3 });
  assert.deepEqual(await expectStatus(await rsvp(event, third), 200), { rsvpStatus: "confirmed" });
  assert.equal((await secondRef.get()).get("rsvpStatus"), "confirmed");
  await expectTexts(event, [secondRef]);
  assert.ok((await emailRecipients(event)).includes(thirdRef.id));
});

test("capacity changes text each promoted guest once and rejected changes text nobody", async (t) => {
  const [host, outsider, ...guests] = await Promise.all(Array.from({ length: 6 }, () => signIn()));
  const event = await createEvent(t, host, 1);
  const refs = [];
  for (const guest of guests) {
    refs.push(await addMember(event, guest));
    await expectStatus(await rsvp(event, guest), 200);
  }
  await expectTexts(event, []);

  // Only the owner can change capacity.
  assert.equal((await changeCapacity(event, outsider, 10)).status, 404);
  await expectTexts(event, []);

  // Rejected changes roll back without promoting anyone.
  assert.equal((await expectStatus(await changeCapacity(event, host, 3, [refs[1].id]), 409)).code, "stale_selection");
  await expectTexts(event, []);
  assert.equal((await refs[1].get()).get("rsvpStatus"), "waitlisted");

  assert.deepEqual(await expectStatus(await changeCapacity(event, host, 3), 200),
    { capacity: 3, promotedCount: 2, removedCount: 0 });
  await expectTexts(event, refs.slice(1, 3));
  assert.equal((await expectStatus(await changeCapacity(event, host, 3), 200)).promotedCount, 0);
  await expectTexts(event, refs.slice(1, 3));

  assert.equal((await expectStatus(await changeCapacity(event, host, 1), 409)).code, "insufficient_selection");
  await expectTexts(event, refs.slice(1, 3));

  assert.equal((await expectStatus(await changeCapacity(event, host, null), 200)).promotedCount, 1);
  await expectTexts(event, refs.slice(1));
  assert.equal((await expectStatus(await changeCapacity(event, host, null), 200)).promotedCount, 0);
  await expectTexts(event, refs.slice(1));
});

test("a host's manual confirmation texts promoted waitlisted guests but not direct additions", async (t) => {
  const [host, outsider, newcomer, redeemed, ahead, waiting, later] = await Promise.all(
    Array.from({ length: 7 }, () => signIn()),
  );
  const event = await createEvent(t, host, 1);
  const filler = await signIn();
  await addMember(event, filler, { rsvpStatus: "confirmed" });

  // Confirming a waitlisted guest also promotes everyone ahead of them in the queue.
  const aheadRef = await addMember(event, ahead, { rsvpStatus: "waitlisted", waitlistPosition: 1 });
  const waitingRef = await addMember(event, waiting, { rsvpStatus: "waitlisted", waitlistPosition: 2 });
  const laterRef = await addMember(event, later, { rsvpStatus: "waitlisted", waitlistPosition: 3 });
  assert.equal((await addGuest(event, outsider, waiting)).status, 404);
  await expectStatus(await addGuest(event, host, waiting), 409);
  await expectTexts(event, []);

  await event.update({ capacity: 3 });
  await expectStatus(await addGuest(event, host, waiting), 200);
  await expectStatus(await addGuest(event, host, waiting), 200);
  assert.equal((await laterRef.get()).get("rsvpStatus"), "waitlisted");
  await expectTexts(event, [aheadRef, waitingRef]);

  // Adding a guest who was not waitlisted promotes the queue first; the added guest gets only an email.
  await event.update({ capacity: null });
  const redeemedRef = await addMember(event, redeemed);
  await expectStatus(await addGuest(event, host, redeemed), 200);
  assert.equal((await laterRef.get()).get("rsvpStatus"), "confirmed");
  await expectStatus(await addGuest(event, host, newcomer), 200);
  await expectTexts(event, [aheadRef, waitingRef, laterRef]);
  const emailed = await emailRecipients(event);
  for (const ref of [redeemedRef, participant(event, newcomer.uid)]) assert.ok(emailed.includes(ref.id));
});

test("concurrent cancellations and capacity changes text each promoted guest exactly once", async (t) => {
  const host = await signIn();
  const confirmedGuests = await Promise.all(Array.from({ length: 3 }, () => signIn()));
  const event = await createEvent(t, host, 3);
  for (const guest of confirmedGuests) await addMember(event, guest, { rsvpStatus: "confirmed" });
  const seed = db.batch();
  const waitlisted = Array.from({ length: 8 }, (_, index) => {
    const ref = participant(event, `waitlisted-${randomUUID()}`);
    seed.create(ref, {
      uid: `waitlisted-${index}-${randomUUID()}`, membershipStatus: "active", blockedAt: null,
      rsvpStatus: "waitlisted", waitlistPosition: index + 1, joinedAt: Timestamp.now(),
    });
    return ref;
  });
  await seed.commit();

  const responses = await Promise.all([
    ...confirmedGuests.map((guest) => cancel(event, guest)),
    // Equal limits keep every edit valid whichever order the transactions commit in.
    ...Array.from({ length: 3 }, () => changeCapacity(event, host, 6)),
  ]);
  for (const response of responses) assert.ok([200, 204].includes(response.status), await response.text());

  const promoted = [];
  for (const ref of waitlisted) if ((await ref.get()).get("rsvpStatus") === "confirmed") promoted.push(ref);
  const capacity = (await event.get()).get("capacity");
  assert.equal(promoted.length, Math.min(capacity, waitlisted.length));
  await expectTexts(event, promoted);
  assert.deepEqual(await emailRecipients(event), promoted.map(({ id }) => id).sort());
});

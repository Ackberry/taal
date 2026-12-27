import assert from "node:assert/strict";
import console from "node:console";
import process from "node:process";
import test from "node:test";
import { deleteApp, initializeApp } from "firebase-admin/app";
import { getFirestore, Timestamp } from "firebase-admin/firestore";
import { runEmailQueue } from "./email-worker.js";

const skip = !process.env.FIRESTORE_EMULATOR_HOST && "Set FIRESTORE_EMULATOR_HOST to run the isolated queue tests.";
const timestamp = (value) => Timestamp.fromDate(new Date(value));

async function fixture(t, name) {
  const app = initializeApp({ projectId: `demo-taal-${name}` }, name);
  const db = getFirestore(app);
  const event = db.collection("events").doc("queue-test");
  const batches = db.collection("eventEmailBatches");
  const deliveries = db.collection("emailDeliveries");
  const contacts = db.collection("guestContacts");
  const control = db.collection("emailDeliveryControl");
  const quota = control.doc("resend");
  const legacyQuota = control.doc("brevo");
  t.after(async () => {
    try {
      await Promise.all([event, batches, deliveries, control, contacts].map((ref) => db.recursiveDelete(ref)));
    } finally {
      await deleteApp(app);
    }
  });

  const joinedAt = timestamp("2032-01-01T00:00:00Z");
  const members = Object.fromEntries(["a", "b", "c", "disabled", "missing"].map((id) => [
    id, { participantId: id, uid: id, joinedAt },
  ]));
  const seed = db.batch().create(event, {
    name: "Event listing name", startAt: timestamp("2032-01-03T00:00:00Z"),
    privateDetails: { location: "Private location" },
  });
  for (const recipient of Object.values(members)) {
    seed.create(event.collection("participants").doc(recipient.participantId), {
      uid: recipient.uid, joinedAt, rsvpStatus: "confirmed", membershipStatus: "active",
    });
  }
  await seed.commit();

  const users = new Map([["a", "guest-a@example.test"], ["b", "guest-b@example.test"]]);
  const auth = {
    async getUsers(ids) {
      return { users: ids.filter(({ uid }) => uid !== "missing").map(({ uid }) => ({
        uid, email: uid === "disabled" ? "disabled@example.test" : users.get(uid), disabled: uid === "disabled",
      })) };
    },
    async getUser(uid) {
      return { uid, email: users.get(uid) };
    },
  };
  const sendLog = [];
  let now = new Date("2032-01-01T23:58:00Z");
  const run = ({ limit = 1, ...options } = {}) => runEmailQueue({
    db, auth, timeZone: "UTC", appOrigin: "https://taal.example.test",
    resendLimits: { daily: limit, monthly: 100, requestsPerSecond: 3 },
    sleep: async () => {},
    clock: () => now,
    sendEmail: async (message) => { sendLog.push(message); return "sent"; },
    ...options,
  });
  const queue = (id, recipients, labels = ["Venue or address"]) => batches.doc(id).create({
    eventId: event.id, labels, createdAt: Timestamp.fromDate(now),
    recipients: recipients.map((recipient) => members[recipient]), state: "pending",
  });
  const seedDelivery = (id, kind, readyWindow) => deliveries.doc(id).create({
    eventId: event.id, recipient: members.b, kind, priority: kind === "announcement" ? 1 : 0,
    labels: ["Old venue"], state: "queued", createdAt: timestamp("2032-01-01T23:50:00Z"), readyWindow,
  });
  return { event, batches, deliveries, quota, legacyQuota, contacts, users, sendLog, queue, seedDelivery, run,
    setTime: (time) => { now = new Date(time); } };
}

test("local quota holds old updates and announcements, leaving fresh work and no-email records intact", { skip }, async (t) => {
  const logger = t.mock.method(console, "info", () => {});
  const f = await fixture(t, "email-local-quota");
  await f.queue("change", ["a", "b", "c", "disabled", "missing"]);
  await f.seedDelivery("announcement", "announcement", "2032-01-01");
  await f.seedDelivery("legacy-carried", "event-update", "2032-01-02");

  await f.run();
  assert.equal(f.sendLog.length, 1);
  assert.equal(f.sendLog[0].email, f.users.get("a"));
  assert.match(f.sendLog[0].textContent, /Event listing name.*Updated: Venue or address/s);
  assert.match(f.sendLog[0].textContent, /https:\/\/taal.example.test\/events\/queue-test/);
  assert.doesNotMatch(f.sendLog[0].textContent, /Private location|invite/);
  const oldSnapshots = [];
  for (const id of ["change-b", "announcement"]) {
    const held = await f.deliveries.doc(id).get();
    assert.equal(held.get("state"), "queued");
    assert.equal(held.get("readyWindow"), "2032-01-01");
    assert.equal(held.get("finishedAt"), undefined);
    oldSnapshots.push(held);
  }
  assert.ok(logger.mock.calls.map(({ arguments: [line] }) => JSON.parse(line)).some(
    (record) => record.operation === "email_queue_held" && record.window === "2032-01-01" && record.count === 2,
  ));
  const noEmail = await f.deliveries.doc("change-c").get();
  assert.equal(noEmail.get("state"), "skipped");
  assert.equal(noEmail.get("reason"), "no_email");
  assert.ok(noEmail.get("finishedAt") instanceof Timestamp);
  for (const id of ["disabled", "missing"]) {
    const skipped = await f.deliveries.doc(`change-${id}`).get();
    assert.equal(skipped.get("state"), "skipped");
    assert.equal(skipped.get("reason"), "ineligible");
  }
  const expanded = await f.batches.doc("change").get();
  assert.equal(expanded.get("deliveryCount"), 2);
  assert.equal(expanded.get("skippedCount"), 3);

  // A pending batch that missed its window remains a durable, unsent delivery.
  await f.queue("late-expansion", ["b"], ["Old reference images"]);
  f.setTime("2032-01-02T00:01:00Z");
  await f.queue("fresh", ["b"], ["New name"]);
  f.users.set("b", "new-address@example.test");
  await f.run();
  await f.run();
  assert.equal(f.sendLog.length, 2);
  assert.equal(f.sendLog[1].email, "new-address@example.test");
  assert.match(f.sendLog[1].textContent, /Updated: New name/);
  assert.equal((await f.deliveries.doc("fresh-b").get()).get("state"), "sent");
  assert.equal((await f.quota.get()).get("window"), "2032-01-02");

  f.setTime("2032-01-04T00:01:00Z");
  await f.run();
  assert.equal(f.sendLog.length, 2);
  for (const previous of oldSnapshots) {
    assert.deepEqual((await previous.ref.get()).data(), previous.data());
  }
  for (const id of ["legacy-carried", "late-expansion-b"]) {
    const held = await f.deliveries.doc(id).get();
    assert.equal(held.get("state"), "queued");
    assert.equal(held.get("readyWindow"), "2032-01-01");
  }
  assert.equal((await f.deliveries.doc("change-c").get()).get("finishedAt").toMillis(), noEmail.get("finishedAt").toMillis());
});

test("a queued event update uses a phone-only guest’s latest saved email", { skip }, async (t) => {
  const f = await fixture(t, "email-corrected-contact");
  const contact = f.contacts.doc("c");
  const original = "original@example.test";
  const corrected = "corrected@example.test";
  await contact.set({ contactEmail: original });
  await f.queue("change", ["a", "c"]);

  // One permit lets the first delivery send while the second stays queued.
  await f.run();
  assert.deepEqual(f.sendLog.map(({ email }) => email), [f.users.get("a")]);
  const pending = await f.deliveries.doc("change-c").get();
  assert.equal(pending.get("state"), "queued");
  assert.doesNotMatch(JSON.stringify(pending.data()), /original@example\.test/);

  await contact.set({ contactEmail: corrected });
  await f.run({ limit: 2 });
  assert.deepEqual(f.sendLog.map(({ email }) => email), [f.users.get("a"), corrected]);
  const sent = await pending.ref.get();
  assert.equal(sent.get("state"), "sent");
  assert.doesNotMatch(JSON.stringify(sent.data()), /(?:original|corrected)@example\.test/);
});

test("provider quota stops further submissions, even below the local cap", { skip }, async (t) => {
  const f = await fixture(t, "email-provider-quota");
  await f.queue("old", ["a", "b"]);
  const rejected = [];
  await f.run({ limit: 5, sendEmail: async (message) => { rejected.push(message.email); return "daily_quota"; } });
  assert.deepEqual(rejected, ["guest-a@example.test"]);
  assert.equal((await f.quota.get()).get("dailyExhausted"), true);
  await f.run({ limit: 5 });
  assert.equal(f.sendLog.length, 0);
  const providerHeld = await f.deliveries.doc("old-a").get();
  assert.equal(providerHeld.get("state"), "queued");
  assert.equal(providerHeld.get("reason"), "daily_quota");
  assert.equal(providerHeld.get("readyWindow"), "2032-01-01");
  assert.equal((await f.deliveries.doc("old-b").get()).get("state"), "queued");

  f.setTime("2032-01-02T12:00:00Z");
  await f.queue("fresh", ["b"], ["New schedule"]);
  await f.run({ limit: 5 });
  assert.deepEqual(f.sendLog.map(({ email }) => email), ["guest-b@example.test"]);
  assert.match(f.sendLog[0].textContent, /Updated: New schedule/);
  assert.deepEqual((await providerHeld.ref.get()).data(), providerHeld.data());
  assert.equal((await f.quota.get()).get("used"), 1);
});

test("a transient retry pauses the current window and releases its quota permit", { skip }, async (t) => {
  const f = await fixture(t, "email-retry");
  await f.queue("change", ["a"]);
  await f.run({ sendEmail: async () => "retry" });
  const retried = await f.deliveries.doc("change-a").get();
  assert.equal(retried.get("state"), "queued");
  assert.equal(retried.get("reason"), "retry");
  assert.equal((await f.quota.get()).get("used"), 0);

  f.setTime("2032-01-01T23:58:30Z");
  await f.run();
  assert.equal(f.sendLog.length, 0);
  f.setTime("2032-01-01T23:59:01Z");
  await f.run();
  await f.run();
  assert.equal(f.sendLog.length, 1);
  assert.equal((await retried.ref.get()).get("state"), "sent");
});

test("the boundary guard releases its permit without sending old work after reset", { skip }, async (t) => {
  const f = await fixture(t, "email-boundary");
  f.setTime("2032-01-01T23:59:51Z");
  await f.queue("old", ["a"]);
  await f.run();
  assert.equal(f.sendLog.length, 0);
  assert.equal((await f.quota.get()).get("used"), 0);
  assert.equal((await f.deliveries.doc("old-a").get()).get("reason"), "boundary");

  f.setTime("2032-01-02T00:00:10Z");
  await f.queue("fresh", ["b"]);
  await f.run();
  assert.deepEqual(f.sendLog.map(({ email }) => email), ["guest-b@example.test"]);
  assert.equal((await f.deliveries.doc("old-a").get()).get("state"), "queued");
});

test("parallel worker runs share the same atomic quota reservation", { skip }, async (t) => {
  const f = await fixture(t, "email-atomic-quota");
  await f.queue("change", ["a", "b"]);
  await Promise.all([f.run(), f.run()]);
  assert.deepEqual(f.sendLog.map(({ email }) => email), ["guest-a@example.test"]);
  assert.equal((await f.quota.get()).get("used"), 1);
  assert.equal((await f.deliveries.doc("change-a").get()).get("state"), "sent");
  assert.equal((await f.deliveries.doc("change-b").get()).get("state"), "queued");
});

test("delivers a pending host invitation and discards a revoked one", {
  skip,
}, async (t) => {
  const app = initializeApp({ projectId: "demo-taal-host-email" }, "host-invite-test");
  const db = getFirestore(app);
  const invitations = db.collection("hostInvitations");
  const deliveries = db.collection("emailDeliveries");
  t.after(() => Promise.all([db.collection("emailDeliveryControl"), invitations, deliveries].map((ref) => db.recursiveDelete(ref))));
  let now = new Date("2032-01-01T13:00:00Z");
  const createdAt = Timestamp.fromDate(now);
  const token = "test-token";
  const email = "invitee@example.test";
  const batch = db.batch();
  for (const id of ["pending", "revoked"]) {
    batch.create(invitations.doc(id), {
      email, expiresAt: timestamp("2032-01-03T00:00:00Z"),
      ...(id === "revoked" && { revokedAt: createdAt }),
    });
    batch.create(deliveries.doc(id), {
      token, invitationId: id, kind: "host-invite", priority: 0, state: "queued",
      readyWindow: "0000-00-00",
      createdAt: id === "revoked" ? timestamp("2032-01-01T12:59:00Z") : createdAt,
    });
  }
  await batch.commit();
  const sendLog = [];
  const run = () => runEmailQueue({
    db, appOrigin: "https://taal.example.test", timeZone: "UTC",
    resendLimits: { daily: 1, monthly: 10, requestsPerSecond: 3 }, sleep: async () => {},
    clock: () => now,
    sendEmail: async (message) => { sendLog.push(message); return "sent"; },
  });
  await db.collection("emailDeliveryControl").doc("resend").set({ window: "2032-01-01", used: 1, monthUsed: 1 });
  await run();
  assert.equal(sendLog.length, 0);
  now = new Date("2032-01-02T13:00:00Z");
  await run();
  now = new Date("2032-01-02T13:00:01Z");
  await run();

  assert.equal(sendLog.length, 1);
  assert.equal(sendLog[0].email, email);
  assert.match(sendLog[0].textContent, /https:\/\/taal.example.test\/host\/invite\/pending-test-token/);
  assert.equal((await deliveries.doc("pending").get()).get("state"), "sent");
  assert.equal((await deliveries.doc("revoked").get()).get("reason"), "invitation_unavailable");
  assert.equal((await deliveries.doc("pending").get()).get("token"), undefined);
  assert.equal((await deliveries.doc("revoked").get()).get("token"), undefined);
});

test("due legacy invitation rows do not block fresh work, strand live invites, or send expired invites", { skip }, async (t) => {
  const f = await fixture(t, "email-legacy-invitations");
  const db = f.deliveries.firestore;
  const invitations = db.collection("hostInvitations");
  t.after(() => db.recursiveDelete(invitations));
  const batch = db.batch();
  for (const [id, readyWindow, expiresAt] of [
    ["live-before", "2032-01-02", "2032-01-08T00:00:00Z"],
    ["expired-before", "2032-01-02", "2032-01-03T00:00:00Z"],
    ["live-today", "2032-01-03", "2032-01-08T00:00:00Z"],
    ["live-tomorrow", "2032-01-04", "2032-01-08T00:00:00Z"],
  ]) {
    batch.create(invitations.doc(id), { email: `${id}@example.test`, expiresAt: timestamp(expiresAt) });
    batch.create(f.deliveries.doc(id), {
      kind: "host-invite", priority: 0, state: "queued", invitationId: id, token: "fixture-token", readyWindow,
      createdAt: timestamp("2032-01-01T12:00:00Z"),
    });
  }
  await batch.commit();

  f.setTime("2032-01-03T12:00:00Z");
  await f.queue("fresh-event", ["a"]);
  await f.run({ limit: 8 });
  await f.run({ limit: 8 });

  assert.deepEqual(f.sendLog.map(({ email }) => email).sort(), [
    "guest-a@example.test", "live-before@example.test", "live-today@example.test",
  ]);
  assert.equal((await f.deliveries.doc("expired-before").get()).get("reason"), "invitation_unavailable");
  assert.equal((await f.deliveries.doc("expired-before").get()).get("token"), undefined);
  assert.equal((await f.deliveries.doc("live-tomorrow").get()).get("state"), "queued");
});

test("an RSVP confirmation batch sends ahead of a pending announcement", { skip }, async (t) => {
  const f = await fixture(t, "email-rsvp-confirmation");
  await f.seedDelivery("announcement", "announcement", "2032-01-01");
  await f.batches.doc("rsvp-b-1").create({
    kind: "rsvp-confirmation", eventId: "queue-test", createdAt: Timestamp.fromDate(new Date("2032-01-01T23:58:00Z")),
    recipients: [{ participantId: "b", uid: "b", joinedAt: timestamp("2032-01-01T00:00:00Z") }], state: "pending",
  });

  await f.run();
  assert.deepEqual(f.sendLog.map(({ email }) => email), [f.users.get("b")]);
  assert.match(f.sendLog[0].subject, /RSVP confirmed/);
  assert.match(f.sendLog[0].textContent, /Event listing name.*Your RSVP is confirmed\..*https:\/\/taal.example.test\/events\/queue-test$/s);
  assert.doesNotMatch(f.sendLog[0].textContent, /Private location|invite/);
  const delivery = await f.deliveries.doc("rsvp-b-1-b").get();
  assert.equal(delivery.get("kind"), "rsvp-confirmation");
  assert.equal(delivery.get("priority"), 0);
  assert.equal(delivery.get("labels"), undefined);
  assert.equal(delivery.get("state"), "sent");
  assert.equal((await f.deliveries.doc("announcement").get()).get("state"), "queued");

  await f.run({ limit: 2 });
  assert.equal(f.sendLog.length, 2);
  assert.equal((await f.batches.doc("rsvp-b-1").get()).get("deliveryCount"), 1);
});

test("RSVP confirmations skip guests without an address and recheck membership before sending", { skip }, async (t) => {
  const f = await fixture(t, "email-rsvp-eligibility");
  const participants = f.deliveries.firestore.collection("events").doc("queue-test").collection("participants");
  const createdAt = Timestamp.fromDate(new Date("2032-01-01T23:58:00Z"));
  const joinedAt = timestamp("2032-01-01T00:00:00Z");
  const confirmation = (id, recipient) => f.batches.doc(id).create({
    kind: "rsvp-confirmation", eventId: "queue-test", createdAt, state: "pending",
    recipients: [{ participantId: recipient, uid: recipient, joinedAt }],
  });

  // Guest c has neither an account email nor a saved contact email.
  await confirmation("rsvp-c-first", "c");
  await f.run({ limit: 10 });
  const noEmail = await f.deliveries.doc("rsvp-c-first-c").get();
  assert.equal(noEmail.get("kind"), "rsvp-confirmation");
  assert.equal(noEmail.get("state"), "skipped");
  assert.equal(noEmail.get("reason"), "no_email");
  assert.equal(f.sendLog.length, 0);
  assert.equal((await f.quota.get()).get("used"), 0);

  // A phone-only guest who saved a contact email receives it there.
  await f.contacts.doc("c").set({ contactEmail: "saved-c@example.test" });
  await confirmation("rsvp-c-second", "c");
  await confirmation("rsvp-a-1", "a");
  await confirmation("rsvp-b-1", "b");
  // An exhausted quota still expands the batches without claiming any delivery.
  await f.quota.update({ dailyExhausted: true });
  await f.run();
  await f.quota.update({ dailyExhausted: false });
  assert.equal(f.sendLog.length, 0);
  for (const id of ["rsvp-c-second-c", "rsvp-a-1-a", "rsvp-b-1-b"]) {
    const queued = await f.deliveries.doc(id).get();
    assert.equal(queued.get("state"), "queued");
    assert.equal(queued.get("priority"), 0);
    assert.doesNotMatch(JSON.stringify(queued.data()), /@example\.test/);
  }

  // Guest a cancels and guest b rejoins with a new membership before the worker claims them.
  await participants.doc("a").update({ membershipStatus: "canceled", rsvpStatus: "none" });
  await participants.doc("b").update({ joinedAt: timestamp("2032-01-01T12:00:00Z") });
  await f.run({ limit: 10 });
  await f.run({ limit: 10 });
  assert.deepEqual(f.sendLog.map(({ email }) => email), ["saved-c@example.test"]);
  assert.match(f.sendLog[0].subject, /RSVP confirmed/);
  assert.equal(f.sendLog[0].textContent,
    "Event listing name\n\nYour RSVP is confirmed.\n\nOpen the event in Taal: https://taal.example.test/events/queue-test");
  assert.equal((await f.deliveries.doc("rsvp-c-second-c").get()).get("state"), "sent");
  for (const id of ["rsvp-a-1-a", "rsvp-b-1-b"]) {
    const skipped = await f.deliveries.doc(id).get();
    assert.equal(skipped.get("state"), "skipped");
    assert.equal(skipped.get("reason"), "ineligible");
  }
  assert.equal((await f.quota.get()).get("used"), 1);
  assert.equal((await f.deliveries.where("kind", "==", "rsvp-confirmation").count().get()).data().count, 4);
});

test("a batch without a kind is still delivered as an event update", { skip }, async (t) => {
  const f = await fixture(t, "email-legacy-kind");
  await f.queue("legacy", ["a"]);
  await f.run();
  const delivery = await f.deliveries.doc("legacy-a").get();
  assert.equal(delivery.get("kind"), "event-update");
  assert.equal(delivery.get("priority"), 0);
  assert.deepEqual(delivery.get("labels"), ["Venue or address"]);
  assert.match(f.sendLog[0].subject, /Event details changed/);
  assert.match(f.sendLog[0].textContent, /Updated: Venue or address/);
});

test("a batch with an unknown kind is set aside without holding later batches", { skip }, async (t) => {
  const f = await fixture(t, "email-unknown-kind");
  await f.batches.doc("future").create({
    kind: "future-kind", eventId: "queue-test", createdAt: timestamp("2032-01-01T23:57:00Z"),
    recipients: [{ participantId: "a", uid: "a", joinedAt: timestamp("2032-01-01T00:00:00Z") }], state: "pending",
  });
  await f.queue("update", ["b"]);
  await f.run();
  const future = await f.batches.doc("future").get();
  assert.equal(future.get("state"), "unsupported");
  assert.equal(future.get("reason"), "unknown_kind");
  assert.equal((await f.deliveries.where("kind", "==", "future-kind").count().get()).data().count, 0);
  assert.equal((await f.batches.doc("update").get()).get("state"), "expanded");
  assert.equal(f.sendLog.length, 1);
  assert.equal(f.sendLog[0].email, "guest-b@example.test");
});

test("announcement batches send after pending confirmations and updates, to the latest address, once each", { skip }, async (t) => {
  const f = await fixture(t, "email-announcement");
  const participants = f.deliveries.firestore.collection("events").doc("queue-test").collection("participants");
  const joinedAt = timestamp("2032-01-01T00:00:00Z");
  const recipient = (id) => ({ participantId: id, uid: id, joinedAt });
  // The app records who had an address when the post was published. Guest c is phone-only with a saved contact.
  await f.contacts.doc("c").set({ contactEmail: "saved-c@example.test" });
  await f.batches.doc("announcement-1").create({
    kind: "announcement", eventId: "queue-test", createdAt: timestamp("2032-01-01T23:55:00Z"),
    recipients: ["a", "b", "c"].map(recipient), state: "pending",
  });
  await f.batches.doc("rsvp-c-1").create({
    kind: "rsvp-confirmation", eventId: "queue-test", createdAt: timestamp("2032-01-01T23:56:00Z"),
    recipients: [recipient("c")], state: "pending",
  });
  await f.queue("update", ["a"]);
  // After publication, guest a saves a new address and guest b cancels.
  await f.contacts.doc("a").set({ contactEmail: "latest-a@example.test" });
  await participants.doc("b").update({ membershipStatus: "canceled", rsvpStatus: "none" });

  // The provider asks for a retry on the second announcement.
  let refusals = 0;
  const sendEmail = async (message) => {
    if (/announcement/.test(message.subject) && message.email === "saved-c@example.test" && refusals++ === 0) return "retry";
    f.sendLog.push(message);
    return "sent";
  };
  await f.run({ limit: 10, sendEmail });
  assert.deepEqual(f.sendLog.map(({ subject, email }) => [subject, email]), [
    ["Taal · RSVP confirmed", "saved-c@example.test"],
    ["Taal · Event details changed", "latest-a@example.test"],
    ["Taal · New event announcement", "latest-a@example.test"],
  ]);
  assert.equal((await f.deliveries.doc("announcement-1-c").get()).get("state"), "queued");

  f.setTime("2032-01-01T23:59:10Z");
  await f.run({ limit: 10, sendEmail });
  await f.run({ limit: 10, sendEmail });
  assert.equal(f.sendLog.length, 4);
  assert.deepEqual([f.sendLog[3].subject, f.sendLog[3].email], ["Taal · New event announcement", "saved-c@example.test"]);
  assert.equal(f.sendLog[3].textContent,
    "Event listing name\n\nA new announcement is available.\n\nOpen the event in Taal: https://taal.example.test/events/queue-test");
  assert.equal((await f.quota.get()).get("used"), 4);

  const expanded = await f.batches.doc("announcement-1").get();
  assert.equal(expanded.get("state"), "expanded");
  for (const [id, state, reason] of [["a", "sent", "sent"], ["b", "skipped", "ineligible"], ["c", "sent", "sent"]]) {
    const delivery = await f.deliveries.doc(`announcement-1-${id}`).get();
    assert.equal(delivery.get("kind"), "announcement");
    assert.equal(delivery.get("priority"), 1);
    assert.equal(delivery.get("state"), state);
    assert.equal(delivery.get("reason"), reason);
    assert.equal(delivery.get("labels"), undefined);
    assert.doesNotMatch(JSON.stringify(delivery.data()), /@example\.test|Private location/);
  }
});

function queueClosure(f, recipients) {
  return f.batches.doc("closure").create({
    kind: "event-closure", eventId: f.event.id, eventName: "Original listing name",
    recipients: recipients.map((uid) => ({ participantId: uid, uid })),
    state: "pending", createdAt: timestamp("2032-01-01T23:58:00Z"),
  });
}

test("closure emails use the recorded audience and listing name and supersede older notices", { skip }, async (t) => {
  const f = await fixture(t, "email-closure");
  await f.queue("pending-update", ["a"]);
  const older = ["event-update", "rsvp-confirmation", "announcement"];
  for (const kind of older) await f.seedDelivery(kind, kind, "2032-01-01");
  await f.contacts.doc("b").create({ contactEmail: "updated-b@example.test" });
  await f.event.collection("participants").doc("b").update({ rsvpStatus: "waitlisted" });

  await f.event.update({ closedAt: timestamp("2032-01-01T23:58:00Z") });
  await queueClosure(f, ["a", "b"]);
  // The worker uses the name fixed at closure, even if a later administrative correction changed it.
  await f.event.update({ name: "Different name in Firestore" });
  await f.run({ limit: 10 });
  await f.run({ limit: 10 });

  assert.deepEqual(f.sendLog.map(({ deliveryId }) => deliveryId).sort(), ["closure-a", "closure-b"]);
  assert.deepEqual(f.sendLog.map(({ email }) => email).sort(), ["guest-a@example.test", "updated-b@example.test"]);
  for (const { subject, textContent } of f.sendLog) {
    assert.equal(subject, "Taal · Event closed");
    assert.equal(textContent, "Original listing name\n\nThis event has been closed in Taal.");
  }
  assert.equal((await f.batches.doc("pending-update").get()).get("reason"), "event_closed");
  assert.equal((await f.deliveries.doc("pending-update-a").get()).exists, false);
  for (const id of older) {
    const delivery = await f.deliveries.doc(id).get();
    assert.deepEqual([delivery.get("state"), delivery.get("reason")], ["skipped", "event_closed"]);
  }
  assert.equal((await f.quota.get()).get("used"), 2);
});

test("a closure email stays due after the provider's daily quota resets", { skip }, async (t) => {
  const f = await fixture(t, "email-closure-next-day");
  await f.event.update({ closedAt: timestamp("2032-01-01T23:58:00Z") });
  await queueClosure(f, ["a", "b"]);

  await f.run();
  assert.equal(f.sendLog.length, 1);
  f.setTime("2032-01-02T00:05:00Z");
  await f.run();
  await f.run();
  assert.deepEqual(f.sendLog.map(({ deliveryId }) => deliveryId).sort(), ["closure-a", "closure-b"]);
  assert.equal((await f.quota.get()).get("used"), 1);
  assert.equal((await f.quota.get()).get("monthUsed"), 2);
});

test("a closure batch cannot send for an open event", { skip }, async (t) => {
  const f = await fixture(t, "email-closure-open");
  await queueClosure(f, ["a"]);
  await f.run();
  assert.equal((await f.deliveries.doc("closure-a").get()).get("reason"), "ineligible");
  assert.equal(f.sendLog.length, 0);
});

test("closure during address lookup skips the claimed update and releases quota", { skip }, async (t) => {
  const f = await fixture(t, "email-closure-during-lookup");
  await f.seedDelivery("pending-update", "event-update", "2032-01-01");
  const auth = {
    async getUser(uid) {
      await f.event.update({ closedAt: timestamp("2032-01-01T23:58:00Z") });
      return { uid, email: f.users.get(uid) };
    },
  };
  await f.run({ auth });

  assert.equal(f.sendLog.length, 0);
  const delivery = await f.deliveries.doc("pending-update").get();
  assert.deepEqual([delivery.get("state"), delivery.get("reason")], ["skipped", "event_closed"]);
  assert.equal((await f.quota.get()).get("used"), 0);
  assert.equal((await f.quota.get()).get("monthUsed"), 0);
});

const resendLimits = { daily: 10, monthly: 20, requestsPerSecond: 3 };
const resendOptions = { resendLimits };

test("Resend picks up pending Brevo work without replaying completed or ambiguous deliveries", { skip }, async (t) => {
  const f = await fixture(t, "email-resend-cutover");
  await f.queue("pending", ["a"]);
  await f.legacyQuota.set({ window: "2032-01-01", used: 300 });
  await f.seedDelivery("queued", "event-update", "2032-01-01");
  await f.seedDelivery("old-overflow", "event-update", "2031-12-31");
  for (const state of ["sent", "unknown", "submitting"]) {
    const id = `legacy-${state}`;
    await f.seedDelivery(id, "event-update", "2032-01-01");
    await f.deliveries.doc(id).update({ state, claimedAt: timestamp("2032-01-01T23:45:00Z") });
  }

  const actions = [];
  const options = {
    ...resendOptions,
    sendEmail: async ({ deliveryId }) => {
      actions.push(deliveryId);
      return deliveryId === "queued" ? "unknown" : "sent";
    },
    sleep: async (ms) => { actions.push(ms); },
  };
  await f.run(options);
  await f.run(options);

  assert.deepEqual(actions, ["queued", 334, "pending-a", 334]);
  for (const [id, state] of [
    ["pending-a", "sent"], ["queued", "unknown"], ["legacy-sent", "sent"], ["legacy-unknown", "unknown"],
    ["legacy-submitting", "unknown"], ["old-overflow", "queued"],
  ]) {
    assert.equal((await f.deliveries.doc(id).get()).get("state"), state, id);
  }
  assert.equal((await f.deliveries.doc("legacy-submitting").get()).get("reason"), "interrupted_submission");
  assert.equal((await f.legacyQuota.get()).get("used"), 300);
  assert.equal((await f.quota.get()).get("monthUsed"), 2);
});

test("Resend's UTC daily cap resets without changing the event eligibility window", { skip }, async (t) => {
  const f = await fixture(t, "email-resend-utc");
  const options = { ...resendOptions, timeZone: "America/New_York", resendLimits: { ...resendLimits, daily: 1 } };
  await f.queue("change", ["a", "b"]);
  await f.run(options);
  await f.run(options);
  assert.deepEqual(f.sendLog.map(({ deliveryId }) => deliveryId), ["change-a"]);

  f.setTime("2032-01-02T00:01:00Z");
  await f.run(options);
  assert.deepEqual(f.sendLog.map(({ deliveryId }) => deliveryId), ["change-a", "change-b"]);
  assert.equal((await f.deliveries.doc("change-b").get()).get("readyWindow"), "2032-01-01");
  const quota = await f.quota.get();
  assert.equal(quota.get("window"), "2032-01-02");
  assert.equal(quota.get("used"), 1);
  assert.equal(quota.get("monthUsed"), 2);
});

test("concurrent Resend claims share the monthly cap and it resets at the next UTC month", { skip }, async (t) => {
  const f = await fixture(t, "email-resend-atomic-month");
  const options = { ...resendOptions, resendLimits: { ...resendLimits, monthly: 1 } };
  await f.queue("change", ["a", "b"]);
  await Promise.all([f.run(options), f.run(options)]);
  assert.equal(f.sendLog.length, 1);
  assert.equal((await f.quota.get()).get("monthUsed"), 1);

  f.setTime("2032-01-02T12:00:00Z");
  await f.queue("same-month", ["a"]);
  await f.run(options);
  assert.equal(f.sendLog.length, 1);
  assert.equal((await f.quota.get()).get("used"), 0);
  assert.equal((await f.deliveries.doc("same-month-a").get()).get("state"), "queued");

  f.setTime("2032-02-01T00:01:00Z");
  await f.queue("next-month", ["a"]);
  await f.run(options);
  assert.deepEqual(f.sendLog.map(({ deliveryId }) => deliveryId), ["change-a", "next-month-a"]);
  assert.equal((await f.quota.get()).get("monthUsed"), 1);
});

test("Resend quota responses hold queued mail below configured limits until the correct reset", { skip }, async (t) => {
  const f = await fixture(t, "email-resend-provider-quota");
  const options = { ...resendOptions, timeZone: "America/New_York" };
  await f.queue("change", ["a", "b"]);
  await f.run({ ...options, sendEmail: async () => "daily_quota" });
  await f.run(options);
  assert.equal(f.sendLog.length, 0);
  assert.equal((await f.deliveries.doc("change-a").get()).get("reason"), "daily_quota");
  assert.equal((await f.quota.get()).get("monthUsed"), 0);

  f.setTime("2032-01-02T00:01:00Z");
  await f.run({ ...options, sendEmail: async () => "monthly_quota" });
  assert.equal((await f.deliveries.doc("change-a").get()).get("reason"), "monthly_quota");

  f.setTime("2032-01-03T12:00:00Z");
  await f.queue("while-paused", ["a"]);
  await f.run(options);
  assert.equal(f.sendLog.length, 0);
  assert.equal((await f.deliveries.doc("while-paused-a").get()).get("state"), "queued");

  f.setTime("2032-02-01T12:00:00Z");
  await f.queue("after-reset", ["a"]);
  await f.run(options);
  assert.deepEqual(f.sendLog.map(({ deliveryId }) => deliveryId), ["after-reset-a"]);
  assert.equal((await f.quota.get()).get("monthlyExhausted"), false);
});

test("Resend retry and sender rejection preserve the row and delivery ID across wake-ups", { skip }, async (t) => {
  const f = await fixture(t, "email-resend-retry");
  const options = { ...resendOptions, timeZone: "America/New_York" };
  f.setTime("2032-01-01T23:59:40Z");
  await f.queue("change", ["a"]);
  const attempts = [];
  const refuse = (reason) => ({
    ...options,
    sendEmail: async ({ deliveryId }) => { attempts.push(deliveryId); return reason; },
  });
  await f.run(refuse("retry"));
  f.setTime("2032-01-02T00:00:10Z");
  await f.run(options);
  assert.equal(f.sendLog.length, 0);

  f.setTime("2032-01-02T00:01:00Z");
  await f.run(refuse("unauthorized"));
  const queued = await f.deliveries.doc("change-a").get();
  assert.equal(queued.get("state"), "queued");
  assert.equal(queued.get("reason"), "unauthorized");
  assert.equal((await f.quota.get()).get("monthUsed"), 0);

  f.setTime("2032-01-02T00:02:01Z");
  await f.run(options);
  assert.deepEqual(attempts, ["change-a", "change-a"]);
  assert.deepEqual(f.sendLog.map(({ deliveryId }) => deliveryId), ["change-a"]);
  assert.equal((await f.quota.get()).get("monthUsed"), 1);
});

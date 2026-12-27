import assert from "node:assert/strict";
import console from "node:console";
import process from "node:process";
import test from "node:test";
import { deleteApp, initializeApp } from "firebase-admin/app";
import { getFirestore, Timestamp } from "firebase-admin/firestore";
import { runSmsQueue, verifiedUsPhoneNumber } from "./sms-worker.js";

const skip = !process.env.FIRESTORE_EMULATOR_HOST && "Set FIRESTORE_EMULATOR_HOST to run the isolated queue tests.";
const joinedAt = Timestamp.fromDate(new Date("2032-01-01T00:00:00Z"));
const phoneUser = (uid, phoneNumber) => ({ uid, phoneNumber, providerData: [{ providerId: "phone", phoneNumber }] });

async function fixture(t, name) {
  t.mock.method(console, "info", () => {});
  const app = initializeApp({ projectId: `demo-taal-${name}` }, name);
  const db = getFirestore(app);
  const event = db.collection("events").doc("sms-test");
  const deliveries = db.collection("smsDeliveries");
  t.after(async () => {
    try {
      await Promise.all([event, deliveries].map((ref) => db.recursiveDelete(ref)));
    } finally {
      await deleteApp(app);
    }
  });

  const guests = ["phone", "google", "canada"];
  const seed = db.batch().create(event, { name: "Event listing name", privateDetails: { location: "Private location" } });
  for (const uid of guests) {
    seed.create(event.collection("participants").doc(uid), {
      uid, joinedAt, rsvpStatus: "confirmed", membershipStatus: "active", blockedAt: null,
    });
  }
  await seed.commit();

  const users = new Map([
    ["phone", phoneUser("phone", "+12015550123")],
    ["google", { uid: "google", email: "guest@example.test", providerData: [{ providerId: "google.com" }] }],
    ["canada", phoneUser("canada", "+14165550123")],
  ]);
  const auth = { async getUser(uid) { return users.get(uid); } };
  const sendLog = [];
  const run = (options) => runSmsQueue({
    db, auth, appOrigin: "https://taal.example.test",
    sendSms: async (message) => { sendLog.push(message); return "sent"; },
    ...options,
  });
  const queue = (id, uid) => deliveries.doc(id).create({
    kind: "waitlist-approval", eventId: event.id, state: "queued", createdAt: Timestamp.now(),
    recipient: { participantId: uid, uid, joinedAt },
  });
  return { event, deliveries, sendLog, run, queue };
}

test("only verified U.S. phone sign-ins have an SMS number", () => {
  assert.equal(verifiedUsPhoneNumber(phoneUser("a", "+12015550123")), "+12015550123");
  assert.equal(verifiedUsPhoneNumber(phoneUser("a", "+14165550123")), null);
  assert.equal(verifiedUsPhoneNumber({ ...phoneUser("a", "+12015550123"), disabled: true }), null);
  assert.equal(verifiedUsPhoneNumber({ phoneNumber: "+12015550123", providerData: [{ providerId: "google.com" }] }), null);
});

test("texts a promoted phone guest once and skips other accounts", { skip }, async (t) => {
  const f = await fixture(t, "sms-eligibility");
  await f.queue("phone-1", "phone");
  await f.queue("google-1", "google");
  await f.queue("canada-1", "canada");
  await f.run();
  await f.run();

  assert.deepEqual(f.sendLog, [{
    phoneNumber: "+12015550123",
    content: "Taal: You're off the waitlist for Event listing name. Your RSVP is confirmed. https://taal.example.test/events/sms-test",
  }]);
  assert.equal((await f.deliveries.doc("phone-1").get()).get("state"), "sent");
  for (const id of ["google-1", "canada-1"]) {
    const delivery = await f.deliveries.doc(id).get();
    assert.equal(delivery.get("state"), "skipped");
    assert.equal(delivery.get("reason"), "no_phone");
  }
});

test("rechecks the confirmation and keeps throttled texts queued", { skip }, async (t) => {
  const f = await fixture(t, "sms-recheck");
  await f.event.collection("participants").doc("phone").update({ rsvpStatus: "none", membershipStatus: "canceled" });
  await f.queue("canceled", "phone");
  await f.run();
  assert.equal((await f.deliveries.doc("canceled").get()).get("reason"), "ineligible");

  await f.event.collection("participants").doc("phone").update({ rsvpStatus: "confirmed", membershipStatus: "active" });
  await f.queue("throttled", "phone");
  await f.run({ sendSms: async () => "credits" });
  const held = await f.deliveries.doc("throttled").get();
  assert.equal(held.get("state"), "queued");
  assert.equal(held.get("reason"), "credits");

  await f.run({ sendSms: async () => "unauthorized" });
  const unauthorized = await f.deliveries.doc("throttled").get();
  assert.equal(unauthorized.get("state"), "queued");
  assert.equal(unauthorized.get("reason"), "unauthorized");

  await f.run({ sendSms: async () => "unknown" });
  await f.run();
  assert.equal((await f.deliveries.doc("throttled").get()).get("state"), "unknown");
  assert.equal(f.sendLog.length, 0);
});

test("rejects numbers that are not the account's verified U.S. phone sign-in", () => {
  // The phone provider must hold the same number as the account.
  assert.equal(verifiedUsPhoneNumber({ uid: "a", phoneNumber: "+12015550123",
    providerData: [{ providerId: "phone", phoneNumber: "+12015550124" }] }), null);
  assert.equal(verifiedUsPhoneNumber({ uid: "a", phoneNumber: "+12015550123" }), null);
  assert.equal(verifiedUsPhoneNumber(phoneUser("a", "+1201555")), null);
  assert.equal(verifiedUsPhoneNumber(phoneUser("a", "+442071838750")), null);
  assert.equal(verifiedUsPhoneNumber(phoneUser("a", "12015550123")), null);
  assert.equal(verifiedUsPhoneNumber(null), null);
});

test("a throttled text stays queued, stops the run, and is later sent once", { skip }, async (t) => {
  const f = await fixture(t, "sms-throttle");
  await f.queue("first", "phone");
  await f.queue("second", "phone");
  let attempts = 0;
  await f.run({ sendSms: async () => { attempts++; return "retry"; } });
  assert.equal(attempts, 1);
  const held = (await f.deliveries.doc("first").get()).data();
  assert.equal(held.state, "queued");
  assert.equal(held.reason, "retry");
  assert.equal(held.claimedAt, undefined);
  assert.equal((await f.deliveries.doc("second").get()).get("reason"), undefined);

  await f.run();
  await f.run();
  assert.equal(f.sendLog.length, 2);
  for (const id of ["first", "second"]) assert.equal((await f.deliveries.doc(id).get()).get("state"), "sent");
  assert.doesNotMatch(f.sendLog[0].content, /Private location/);
});

test("exhausted credits keep every text queued until credits return", { skip }, async (t) => {
  const f = await fixture(t, "sms-credits");
  await f.queue("first", "phone");
  await f.queue("second", "phone");
  let attempts = 0;
  await f.run({ sendSms: async () => { attempts++; return "credits"; } });
  assert.equal(attempts, 1);
  assert.deepEqual((await f.deliveries.get()).docs.map((doc) => doc.get("state")), ["queued", "queued"]);
  await f.run();
  assert.equal(f.sendLog.length, 2);
});

test("an interrupted submission becomes unknown and is never resent", { skip }, async (t) => {
  const f = await fixture(t, "sms-interrupted");
  const now = new Date("2032-01-02T00:00:00Z");
  const submitting = (id, minutesAgo) => f.deliveries.doc(id).create({
    kind: "waitlist-approval", eventId: f.event.id, state: "submitting", createdAt: Timestamp.fromDate(now),
    claimedAt: Timestamp.fromMillis(now.getTime() - minutesAgo * 60_000),
    recipient: { participantId: "phone", uid: "phone", joinedAt },
  });
  await submitting("stale", 6);
  await submitting("recent", 1);
  await f.run({ clock: () => now });
  await f.run({ clock: () => now });

  const stale = (await f.deliveries.doc("stale").get()).data();
  assert.equal(stale.state, "unknown");
  assert.equal(stale.reason, "interrupted_submission");
  assert.ok(stale.finishedAt, "interrupted texts record when they finished");
  assert.equal((await f.deliveries.doc("recent").get()).get("state"), "submitting");
  assert.equal(f.sendLog.length, 0);
});

test("finishes a rejected text without retrying it", { skip }, async (t) => {
  const f = await fixture(t, "sms-final");
  await f.queue("rejected", "phone");
  await f.run({ sendSms: async () => "rejected" });
  const rejected = (await f.deliveries.doc("rejected").get()).data();
  assert.equal(rejected.state, "skipped");
  assert.equal(rejected.reason, "rejected");
  await f.run();
  assert.equal(f.sendLog.length, 0);
});

test("skips disabled, deleted, rejoined, and blocked guests and retries auth outages", { skip }, async (t) => {
  const f = await fixture(t, "sms-accounts");
  const participants = f.event.collection("participants");
  await participants.doc("phone").update({ joinedAt: Timestamp.fromDate(new Date("2032-01-05T00:00:00Z")) });
  await participants.doc("canada").update({ blockedAt: Timestamp.now() });
  for (const uid of ["disabled", "deleted", "outage"]) {
    await participants.doc(uid).create({ uid, joinedAt, rsvpStatus: "confirmed", membershipStatus: "active", blockedAt: null });
  }
  for (const uid of ["phone", "canada", "disabled", "deleted"]) await f.queue(uid, uid);

  const auth = {
    async getUser(uid) {
      if (uid === "disabled") return { ...phoneUser(uid, "+12015550125"), disabled: true };
      if (uid === "outage") throw Object.assign(new Error("Unavailable"), { code: "auth/internal-error" });
      throw Object.assign(new Error("Missing"), { code: "auth/user-not-found" });
    },
  };
  await f.run({ auth });
  for (const id of ["phone", "canada", "disabled", "deleted"]) {
    const delivery = (await f.deliveries.doc(id).get()).data();
    assert.deepEqual([id, delivery.state, delivery.reason], [id, "skipped", "ineligible"]);
  }

  await f.queue("outage", "outage");
  await f.run({ auth });
  const held = (await f.deliveries.doc("outage").get()).data();
  assert.equal(held.state, "queued");
  assert.equal(held.reason, "retry");
  assert.equal(f.sendLog.length, 0);
});

test("a deleted event skips its queued texts", { skip }, async (t) => {
  const f = await fixture(t, "sms-deleted-event");
  await f.queue("orphan", "phone");
  await f.event.delete();
  await f.run();
  assert.equal((await f.deliveries.doc("orphan").get()).get("reason"), "ineligible");
  assert.equal(f.sendLog.length, 0);
});

test("a closed event skips queued texts and texts claimed before the phone lookup", { skip }, async (t) => {
  const f = await fixture(t, "sms-closed-event");
  await f.queue("first", "phone");
  await f.run({
    auth: {
      async getUser(uid) {
        await f.event.update({ closedAt: Timestamp.now() });
        return phoneUser(uid, "+12015550123");
      },
    },
  });

  await f.queue("second", "phone");
  await f.run({ auth: { getUser: () => assert.fail("closed event attempted a phone lookup") } });

  for (const id of ["first", "second"]) {
    const delivery = await f.deliveries.doc(id).get();
    assert.deepEqual([delivery.get("state"), delivery.get("reason")], ["skipped", "event_closed"]);
  }
  assert.equal(f.sendLog.length, 0);
});

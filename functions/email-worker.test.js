import assert from "node:assert/strict";
import process from "node:process";
import test from "node:test";
import { initializeApp } from "firebase-admin/app";
import { getFirestore, Timestamp } from "firebase-admin/firestore";
import { runEmailQueue } from "./email-worker.js";

const emulatorAddress = process.env.FIRESTORE_EMULATOR_HOST;
const timestamp = (value) => Timestamp.fromDate(new Date(value));

test("defers event updates before reset, skips quota overflow announcements, and sends each update once", {
  skip: !emulatorAddress && "Set FIRESTORE_EMULATOR_HOST to run the isolated queue test.",
}, async (t) => {
  const app = initializeApp({ projectId: "demo-taal-email-worker" });
  const db = getFirestore(app);
  const event = db.collection("events").doc("queue-test");
  const batches = db.collection("eventEmailBatches");
  const delivery = db.collection("emailDeliveries");
  const quota = db.collection("emailDeliveryControl");
  t.after(() => Promise.all([event, batches, delivery, quota].map((ref) => db.recursiveDelete(ref))));

  let now = new Date("2032-01-01T23:58:00Z");
  const joinedAt = timestamp("2032-01-01T00:00:00Z");
  const members = ["a", "b", "c"].map((id) => ({ participantId: id, uid: id, joinedAt }));
  const users = new Map([["a", "guest-a@example.test"], ["b", "guest-b@example.test"]]);
  const auth = {
    async getUsers(ids) {
      return { users: ids.map(({ uid }) => ({ uid, email: users.get(uid) })) };
    },
    async getUser(uid) {
      return { uid, email: users.get(uid) };
    },
  };
  const sendLog = [];
  const run = () => runEmailQueue({
    db, auth, limit: 1, timeZone: "UTC", appOrigin: "https://taal.example.test",
    clock: () => now,
    sendEmail: async (message) => { sendLog.push(message); return "sent"; },
  });
  const createdAt = Timestamp.fromDate(now);
  const batch = db.batch().create(event, {
    name: "Event listing name", startAt: timestamp("2032-01-03T00:00:00Z"),
    privateDetails: { location: "Private location" },
  });
  for (const recipient of members) {
    batch.create(event.collection("participants").doc(recipient.participantId), {
      uid: recipient.uid, joinedAt, rsvpStatus: "confirmed", membershipStatus: "active",
    });
  }
  batch.create(batches.doc("change"), {
    eventId: event.id, labels: ["Venue or address"], createdAt, recipients: members, state: "pending",
  });
  batch.create(delivery.doc("announcement"), {
    eventId: event.id, recipient: members[0], kind: "announcement", priority: 1,
    state: "queued", createdAt, readyWindow: "2032-01-01",
  });
  await batch.commit();

  await run();
  assert.equal(sendLog.length, 1);
  assert.equal(sendLog[0].email, users.get("a"));
  assert.match(sendLog[0].textContent, /Event listing name.*Updated: Venue or address/s);
  assert.match(sendLog[0].textContent, /https:\/\/taal.example.test\/events\/queue-test/);
  assert.doesNotMatch(sendLog[0].textContent, /Private location|invite/);
  assert.equal((await delivery.doc("change-b").get()).get("reason"), "quota_deferred");
  assert.equal((await delivery.doc("change-c").get()).exists, false);
  assert.equal((await delivery.doc("announcement").get()).get("reason"), "announcement_quota");

  now = new Date("2032-01-02T00:01:00Z");
  users.set("b", "new-address@example.test");
  await run();
  await run();
  assert.equal(sendLog.length, 2);
  assert.equal(sendLog[1].email, "new-address@example.test");
  assert.equal((await delivery.doc("change-b").get()).get("state"), "sent");
  assert.equal((await quota.doc("brevo").get()).get("window"), "2032-01-02");
});

test("delivers a pending host invitation and discards a revoked one", {
  skip: !emulatorAddress && "Set FIRESTORE_EMULATOR_HOST to run the isolated queue test.",
}, async (t) => {
  const app = initializeApp({ projectId: "demo-taal-host-email" }, "host-invite-test");
  const db = getFirestore(app);
  const invitations = db.collection("hostInvitations");
  const deliveries = db.collection("emailDeliveries");
  t.after(() => Promise.all([db.collection("emailDeliveryControl"), invitations, deliveries].map((ref) => db.recursiveDelete(ref))));
  const now = new Date("2032-01-01T13:00:00Z");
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
      readyWindow: "0000-00-00", createdAt,
    });
  }
  await batch.commit();
  const sendLog = [];
  await runEmailQueue({
    db, appOrigin: "https://taal.example.test", timeZone: "UTC",
    clock: () => now,
    sendEmail: async (message) => { sendLog.push(message); return "sent"; },
  });

  assert.equal(sendLog.length, 1);
  assert.equal(sendLog[0].email, email);
  assert.match(sendLog[0].textContent, /https:\/\/taal.example.test\/host\/invite\/pending-test-token/);
  assert.equal((await deliveries.doc("pending").get()).get("state"), "sent");
  assert.equal((await deliveries.doc("revoked").get()).get("reason"), "invitation_unavailable");
  assert.equal((await deliveries.doc("pending").get()).get("token"), undefined);
  assert.equal((await deliveries.doc("revoked").get()).get("token"), undefined);
});

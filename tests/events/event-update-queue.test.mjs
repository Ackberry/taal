import assert from "node:assert/strict";
import { createHash, randomUUID } from "node:crypto";
import process from "node:process";
import test from "node:test";
import { initializeApp } from "firebase-admin/app";
import { getFirestore, Timestamp } from "firebase-admin/firestore";
import { appOrigin, signIn } from "./emulator-session.mjs";

process.env.FIRESTORE_EMULATOR_HOST ??= "127.0.0.1:8080";
const db = getFirestore(initializeApp({ projectId: "demo-taal" }));

test("event updates record changed labels and the confirmed audience in the same save", async (t) => {
  const [host, guest, waitlisted] = await Promise.all([signIn(), signIn(), signIn()]);
  const event = db.collection("events").doc(`email-update-${randomUUID()}`);
  const allBatches = db.collection("eventEmailBatches").where("eventId", "==", event.id);
  const batches = allBatches.where("kind", "==", "event-update");
  const participant = (account) => event.collection("participants")
    .doc(createHash("sha256").update(account.uid).digest("hex"));
  t.after(async () => {
    for (const doc of (await allBatches.get()).docs) await doc.ref.delete();
    await db.recursiveDelete(event);
  });

  await db.batch()
    .create(event, { name: "Test event", ownerUid: host.uid, startAt: null })
    .create(participant(guest), { uid: guest.uid, joinedAt: Timestamp.now(), membershipStatus: "active", rsvpStatus: "confirmed" })
    .create(participant(waitlisted), { uid: waitlisted.uid, membershipStatus: "active", rsvpStatus: "waitlisted" })
    .commit();

  const update = (part, account, body) => fetch(`${appOrigin}/api/host/events/${event.id}/${part}`, {
    method: "PATCH",
    headers: { origin: appOrigin, cookie: account.cookie, "content-type": "application/json" },
    body: JSON.stringify(body),
  });

  assert.equal((await update("details", guest, { location: "Guest edit" })).status, 404);
  assert.equal((await update("details", host, { location: "New private location" })).status, 200);
  assert.equal((await update("details", host, { location: "New private location" })).status, 200);
  assert.equal((await update("schedule", host, { startAt: "2099-01-01T00:00:00.000Z" })).status, 200);
  assert.equal((await update("capacity", host, { capacity: 3, removeParticipantIds: [] })).status, 200);

  const pending = (await batches.get()).docs.map((doc) => doc.data());
  assert.equal(pending.length, 2);
  assert.deepEqual(pending.map(({ labels }) => labels[0]).sort(), ["Date or time", "Venue or address"]);
  for (const { recipients } of pending) assert.deepEqual(recipients.map(({ uid }) => uid), [guest.uid]);
  assert.doesNotMatch(JSON.stringify(pending), /New private location|2099-01-01/);
});

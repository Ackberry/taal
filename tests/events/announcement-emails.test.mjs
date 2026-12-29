import assert from "node:assert/strict";
import { randomUUID } from "node:crypto";
import { existsSync } from "node:fs";
import { createRequire, registerHooks } from "node:module";
import process from "node:process";
import test from "node:test";
import { fileURLToPath, pathToFileURL, URL } from "node:url";
import { runEmailQueue } from "../../functions/email-worker.js";
import { appOrigin, signIn, signInByPhone } from "./emulator-session.mjs";

// The announcement modules use the app's `@/` alias and extensionless imports, which plain Node can't resolve.
const srcRoot = fileURLToPath(new URL("../../src/", import.meta.url));
registerHooks({
  resolve(specifier, context, nextResolve) {
    const fromSrc = context.parentURL?.startsWith(pathToFileURL(srcRoot).href);
    let base = null;
    if (specifier.startsWith("@/")) base = srcRoot + specifier.slice(2);
    else if (fromSrc && specifier.startsWith(".") && !/\.[cm]?[jt]sx?$/.test(specifier)) {
      base = fileURLToPath(new URL(specifier, context.parentURL));
    }
    if (base) {
      for (const candidate of [`${base}.ts`, `${base}.tsx`, `${base}/index.ts`]) {
        if (existsSync(candidate)) return nextResolve(pathToFileURL(candidate).href, context);
      }
    }
    return nextResolve(specifier, context);
  },
});

process.env.FIREBASE_AUTH_EMULATOR_HOST = "127.0.0.1:9099";
process.env.FIRESTORE_EMULATOR_HOST = "127.0.0.1:8080";
process.env.NEXT_PUBLIC_FIREBASE_PROJECT_ID = "demo-taal";

const { getAuth } = await import("firebase-admin/auth");
const { getFirestore, Timestamp } = await import("firebase-admin/firestore");
const { AnnouncementRecipients } = await import("../../src/lib/events/announcement-email-queue.ts");
const { EventAnnouncements } = await import("../../src/lib/events/event-announcements.ts");
const { HostEventClosure } = await import("../../src/lib/events/host-event-closure.ts");
const { eventAccountKey } = await import("../../src/lib/events/event-participant.ts");
const { getFirebaseAdminApp } = await import("../../src/lib/firebase/admin.ts");

const app = getFirebaseAdminApp();
const db = getFirestore(app);
const auth = getAuth(app);
const batches = db.collection("eventEmailBatches");
const contacts = db.collection("guestContacts");

async function createEvent(t, ownerUid, fields = {}) {
  const event = db.collection("events").doc(`test-${randomUUID()}`);
  await event.create({ ownerUid, name: "Announcement email event", startAt: null, capacity: null, ...fields });
  t.after(async () => {
    for (const doc of (await batches.where("eventId", "==", event.id).get()).docs) await doc.ref.delete();
    await db.recursiveDelete(event);
  });
  return event;
}

/** Creates an Auth account directly, for guests who never need to sign in during the test. */
async function createAccount(t, { email, disabled = false, contactEmail } = {}) {
  const uid = `announcement-${randomUUID()}`;
  await auth.createUser({ uid, ...(email !== undefined && { email }), disabled });
  t.after(() => Promise.all([auth.deleteUser(uid).catch(() => {}), contacts.doc(uid).delete()]));
  if (contactEmail !== undefined) await contacts.doc(uid).set({ contactEmail });
  return { uid };
}

const withEmail = (t, fields) => createAccount(t, { email: `${randomUUID()}@example.test`, ...fields });

async function addMember(event, { uid }, fields = {}) {
  const ref = event.collection("participants").doc(eventAccountKey(uid));
  await ref.create({
    uid, membershipStatus: "active", blockedAt: null, rsvpStatus: "confirmed", waitlistPosition: null,
    joinedAt: Timestamp.now(), ...fields,
  });
  return ref;
}

function call(path, account, method = "POST", body) {
  return fetch(`${appOrigin}/api/${path}`, {
    method,
    headers: { origin: appOrigin, cookie: account.cookie, ...(body !== undefined && { "content-type": "application/json" }) },
    body: body === undefined ? undefined : JSON.stringify(body),
  });
}

async function publish(event, account, text = "Doors open at eight.") {
  const response = await call(`events/${event.id}/announcements`, account, "POST", { text });
  assert.equal(response.status, 201, await response.clone().text());
  return response.json();
}

async function announcementBatches(event) {
  const snapshot = await batches.where("eventId", "==", event.id).get();
  return snapshot.docs.filter((doc) => doc.get("kind") === "announcement");
}

async function recipientIds(event) {
  return (await announcementBatches(event)).flatMap((doc) => doc.get("recipients").map(({ participantId }) => participantId)).sort();
}

const ids = (...refs) => refs.map(({ id }) => id).sort();

test("publishing records confirmed guests who have an email address at that moment", async (t) => {
  const owner = await signIn();
  const event = await createEvent(t, owner.uid);
  const signInEmail = await addMember(event, await withEmail(t));
  const savedContact = await addMember(event, await createAccount(t, { contactEmail: "saved@example.test" }));
  const noEmail = await createAccount(t);
  const noEmailRef = await addMember(event, noEmail);
  await addMember(event, await createAccount(t, { contactEmail: "" }));
  await addMember(event, await withEmail(t, { disabled: true }));
  await addMember(event, { uid: `announcement-missing-${randomUUID()}` });
  const waitlisted = await addMember(event, await withEmail(t), { rsvpStatus: "waitlisted", waitlistPosition: 1 });
  await addMember(event, await withEmail(t), { rsvpStatus: "none" });
  await addMember(event, await withEmail(t), { membershipStatus: "canceled", rsvpStatus: "none" });
  await addMember(event, await withEmail(t), { blockedAt: Timestamp.now() });

  const post = await publish(event, owner, "Private gate code 4471");
  assert.deepEqual(Object.keys(post).sort(), ["id", "publishedAt", "text"]);
  const [batch] = await announcementBatches(event);
  assert.equal((await announcementBatches(event)).length, 1);
  assert.deepEqual(Object.keys(batch.data()).sort(), ["createdAt", "eventId", "kind", "recipients", "state"]);
  assert.equal(batch.get("eventId"), event.id);
  assert.equal(batch.get("state"), "pending");
  for (const recipient of batch.get("recipients")) {
    assert.deepEqual(Object.keys(recipient).sort(), ["joinedAt", "participantId", "uid"]);
  }
  assert.deepEqual(await recipientIds(event), ids(signInEmail, savedContact));
  // The batch names who to email, never what was posted or who posted it.
  const stored = JSON.stringify(batch.data());
  assert.doesNotMatch(stored, /4471|Private gate|@example\.test/);
  assert.doesNotMatch(stored, new RegExp(owner.uid));
  // Publishing records work for the worker and sends nothing itself.
  assert.equal((await db.collection("emailDeliveries").where("eventId", "==", event.id).count().get()).data().count, 0);

  // A first address added later and a later promotion don't change who this post goes to.
  await contacts.doc(noEmail.uid).set({ contactEmail: "later@example.test" });
  await waitlisted.update({ rsvpStatus: "confirmed", waitlistPosition: null });
  await contacts.doc((await savedContact.get()).get("uid")).set({ contactEmail: "changed@example.test" });
  assert.deepEqual(await recipientIds(event), ids(signInEmail, savedContact));

  // The next post is fixed at its own publication, so it includes them.
  await publish(event, owner, "Second post");
  const [first, second] = (await announcementBatches(event))
    .sort((a, b) => a.get("recipients").length - b.get("recipients").length);
  assert.deepEqual(first.get("recipients").map(({ participantId }) => participantId).sort(), ids(signInEmail, savedContact));
  assert.deepEqual(second.get("recipients").map(({ participantId }) => participantId).sort(),
    ids(signInEmail, savedContact, noEmailRef, waitlisted));
});

test("a post from a permitted guest is emailed like the owner's, including to the author", async (t) => {
  const [owner, author] = await Promise.all([signIn(), signIn()]);
  const event = await createEvent(t, owner.uid);
  const authorRef = await addMember(event, author, { grants: ["postAnnouncements"] });
  const reader = await addMember(event, await withEmail(t));

  await publish(event, author, "Guest post");
  const [batch] = await announcementBatches(event);
  assert.deepEqual(await recipientIds(event), ids(authorRef, reader));
  assert.equal(batch.get("authorUid"), undefined);
  assert.doesNotMatch(JSON.stringify(batch.data()), /Guest post/);
});

test("no batch is written when no confirmed guest has an address", async (t) => {
  const owner = await signIn();
  const event = await createEvent(t, owner.uid);
  await addMember(event, await createAccount(t));
  await addMember(event, await withEmail(t), { rsvpStatus: "waitlisted", waitlistPosition: 1 });

  await publish(event, owner);
  assert.equal((await batches.where("eventId", "==", event.id).count().get()).data().count, 0);
  assert.equal((await event.collection("announcements").count().get()).data().count, 1);
});

test("more than 100 recipients are split into batches of 100 with each guest once", async (t) => {
  const owner = await signIn();
  const event = await createEvent(t, owner.uid);
  const guests = await Promise.all(Array.from({ length: 205 }, () => withEmail(t)));
  const writer = db.bulkWriter();
  const joinedAt = Timestamp.now();
  for (const { uid } of guests) {
    writer.create(event.collection("participants").doc(eventAccountKey(uid)), {
      uid, membershipStatus: "active", blockedAt: null, rsvpStatus: "confirmed", waitlistPosition: null, joinedAt,
    });
  }
  await writer.close();

  await publish(event, owner);
  const sizes = (await announcementBatches(event)).map((doc) => doc.get("recipients").length).sort((a, b) => b - a);
  assert.deepEqual(sizes, [100, 100, 5]);
  const recorded = await recipientIds(event);
  assert.equal(new Set(recorded).size, 205);
  assert.deepEqual(recorded, guests.map(({ uid }) => eventAccountKey(uid)).sort());
});

test("a waitlisted guest promoted after publication isn't added to the post's recipients", async (t) => {
  const [owner, leaving] = await Promise.all([signIn(), signIn()]);
  const event = await createEvent(t, owner.uid, { capacity: 1 });
  const leavingRef = await addMember(event, leaving);
  const waiting = await addMember(event, await withEmail(t), { rsvpStatus: "waitlisted", waitlistPosition: 1 });

  await publish(event, owner);
  const canceled = await call(`events/${event.id}/rsvp`, leaving, "DELETE");
  assert.ok(canceled.ok, await canceled.clone().text());
  assert.equal((await waiting.get()).get("rsvpStatus"), "confirmed");
  // The canceled guest stays on the record; the worker skips them because they no longer hold the RSVP.
  assert.deepEqual(await recipientIds(event), ids(leavingRef));
});

test("a post racing a cancellation names the guest only if the post committed first", async (t) => {
  const owner = await signIn();
  for (let round = 0; round < 4; round += 1) {
    const guest = await signIn();
    const event = await createEvent(t, owner.uid);
    const guestRef = await addMember(event, guest);
    const stay = await addMember(event, await withEmail(t));

    const post = () => publish(event, owner, `Round ${round}`);
    const cancel = () => call(`events/${event.id}/rsvp`, guest, "DELETE");
    const [canceled] = round % 2 ? await Promise.all([cancel(), post()]) : (await Promise.all([post(), cancel()])).reverse();
    assert.ok(canceled.ok, await canceled.clone().text());

    assert.equal((await event.collection("announcements").count().get()).data().count, 1);
    const [entry] = (await event.collection("auditEntries").where("action", "==", "event_announcement_published").get()).docs;
    const guestSnapshot = await guestRef.get();
    assert.equal(guestSnapshot.get("rsvpStatus"), "none");
    // Compare Firestore's own commit times in full. The entry's `createdAt` is cut to the millisecond, so it can't
    // order two commits within one. The post reads the record that the cancellation writes, so the times differ.
    assert.ok(!entry.createTime.isEqual(guestSnapshot.updateTime), "the two commits need distinct times to order");
    const postFirst = entry.createTime.valueOf() < guestSnapshot.updateTime.valueOf();
    assert.deepEqual(await recipientIds(event), postFirst ? ids(guestRef, stay) : ids(stay));
  }
});

/** A stand-in for Firebase Auth that records each lookup. Every listed account has an email unless told otherwise. */
function fakeAuth({ noEmail = new Set(), fail = () => false, onLookup = async () => {} } = {}) {
  const lookups = [];
  return {
    lookups,
    async getUsers(identifiers) {
      lookups.push(identifiers.map(({ uid }) => uid));
      await onLookup(lookups.length);
      if (fail(lookups.length)) throw new Error("Auth is unavailable.");
      return {
        users: identifiers.map(({ uid }) => ({ uid, disabled: false, email: noEmail.has(uid) ? undefined : `${uid}@example.test` })),
        notFound: [],
      };
    },
  };
}

async function seedGuests(event, count) {
  const writer = db.bulkWriter();
  const uids = Array.from({ length: count }, () => `fake-${randomUUID()}`);
  for (const uid of uids) {
    writer.create(event.collection("participants").doc(eventAccountKey(uid)), {
      uid, membershipStatus: "active", blockedAt: null, rsvpStatus: "confirmed", waitlistPosition: null, joinedAt: Timestamp.now(),
    });
  }
  await writer.close();
  return uids;
}

const board = (fake) => new EventAnnouncements(db, undefined, () => new AnnouncementRecipients(fake));

test("account lookups run before the transaction in groups of 100 and aren't repeated inside it", async (t) => {
  const ownerUid = `owner-${randomUUID()}`;
  const event = await createEvent(t, ownerUid);
  const uids = await seedGuests(event, 150);
  const fake = fakeAuth();

  const result = await board(fake).publish(event.id, ownerUid, "Service post");
  assert.equal(result.status, "published");
  assert.deepEqual(fake.lookups.map((chunk) => chunk.length), [100, 50]);
  assert.deepEqual(fake.lookups.flat().sort(), [...uids].sort());
  assert.equal((await recipientIds(event)).length, 150);

  // A retried transaction reads with the same instance, so cached accounts aren't looked up again.
  const recipients = new AnnouncementRecipients(fake);
  const eventRef = db.collection("events").doc(event.id);
  for (let attempt = 0; attempt < 2; attempt += 1) {
    const read = await db.runTransaction((transaction) => recipients.read(transaction, eventRef), { readOnly: true });
    assert.equal(read.length, 150);
  }
  assert.deepEqual(fake.lookups.map((chunk) => chunk.length), [100, 50, 100, 50]);
});

test("a guest confirmed after the lookups is checked inside the transaction", async (t) => {
  const ownerUid = `owner-${randomUUID()}`;
  const event = await createEvent(t, ownerUid);
  await seedGuests(event, 2);
  let late;
  const fake = fakeAuth({
    async onLookup(count) {
      if (count === 1) [late] = await seedGuests(event, 1);
    },
  });

  assert.equal((await board(fake).publish(event.id, ownerUid, "Late guest")).status, "published");
  assert.deepEqual(fake.lookups.map((chunk) => chunk.length), [2, 1]);
  assert.deepEqual(fake.lookups[1], [late]);
  assert.equal((await recipientIds(event)).length, 3);
});

test("a failed account lookup stores neither the post nor its recipients", async (t) => {
  const ownerUid = `owner-${randomUUID()}`;
  const event = await createEvent(t, ownerUid);
  await seedGuests(event, 3);

  // Failing before the transaction, and failing for a guest confirmed in between, both refuse the publication.
  const beforeTransaction = fakeAuth({ fail: () => true });
  await assert.rejects(board(beforeTransaction).publish(event.id, ownerUid, "Lost"), /Auth is unavailable/);
  const insideTransaction = fakeAuth({
    fail: (count) => count === 2,
    async onLookup(count) {
      if (count === 1) await seedGuests(event, 1);
    },
  });
  await assert.rejects(board(insideTransaction).publish(event.id, ownerUid, "Lost"), /Auth is unavailable/);

  assert.equal((await event.collection("announcements").count().get()).data().count, 0);
  assert.equal((await event.collection("auditEntries").count().get()).data().count, 0);
  assert.equal((await batches.where("eventId", "==", event.id).count().get()).data().count, 0);

  // Once Auth answers, the same publication goes through once.
  assert.equal((await board(fakeAuth()).publish(event.id, ownerUid, "Kept")).status, "published");
  assert.equal((await event.collection("announcements").count().get()).data().count, 1);
  assert.equal((await recipientIds(event)).length, 4);
});

test("a caller who can't post never reaches Auth", async (t) => {
  const ownerUid = `owner-${randomUUID()}`;
  const event = await createEvent(t, ownerUid);
  const [guestUid] = await seedGuests(event, 1);
  const fake = fakeAuth();

  assert.equal((await board(fake).publish(event.id, guestUid, "Not allowed")).status, "posting_not_allowed");
  assert.equal((await board(fake).publish(event.id, `stranger-${randomUUID()}`, "Not allowed")).status, "event_unavailable");
  assert.deepEqual(fake.lookups, []);
  assert.equal((await batches.where("eventId", "==", event.id).count().get()).data().count, 0);
});

test("a failed contact lookup during closure leaves it open and the retry batches the full audience", async (t) => {
  const ownerUid = `owner-${randomUUID()}`;
  const event = await createEvent(t, ownerUid, { listed: true });
  await seedGuests(event, 100);
  const fake = fakeAuth({
    fail: (count) => count === 2,
    async onLookup(count) {
      if (count === 1) await seedGuests(event, 1);
    },
  });
  const session = { uid: ownerUid };
  await assert.rejects(new HostEventClosure(db, fake).close(event.id, session), /Auth is unavailable/);
  assert.deepEqual(fake.lookups.map((chunk) => chunk.length), [100, 1]);
  const before = await event.get();
  assert.equal(before.get("closedAt"), undefined);
  assert.equal(before.get("listed"), true);
  const notices = batches.where("eventId", "==", event.id);
  assert.equal((await notices.get()).size, 0);

  const closure = new HostEventClosure(db, fakeAuth());
  assert.equal(await closure.close(event.id, session), "closed");
  assert.equal(await closure.close(event.id, session), "closed");
  const queued = (await notices.get()).docs.map((doc) => doc.data());
  assert.deepEqual(queued.map(({ recipients }) => recipients.length).sort((a, b) => a - b), [1, 100]);
  const closedAt = (await event.get()).get("closedAt");
  assert.ok(queued.every(({ kind, createdAt }) => kind === "event-closure" && createdAt.isEqual(closedAt)));
  assert.equal(new Set(queued.flatMap(({ recipients }) => recipients.map(({ uid }) => uid))).size, 101);
});

const deliveries = db.collection("emailDeliveries");
const emailOrigin = "https://taal.example.test";
// The worker sends only within the day a batch was written, so pick a zone whose midnight is far away.
const timeZone = new Date().getUTCHours() === 23 ? "Asia/Tokyo" : "UTC";

// Use the worker's SDK instance so its Timestamp and FieldValue objects match the Firestore client.
const requireFromWorker = createRequire(new URL("../../functions/email-worker.js", import.meta.url));
const { initializeApp: initializeWorkerApp, deleteApp: deleteWorkerApp } = requireFromWorker("firebase-admin/app");
const { getFirestore: getWorkerFirestore } = requireFromWorker("firebase-admin/firestore");

/** Runs the real email worker on the app's data until this event has nothing left to send. */
async function drain(t, event, sendEmail = async () => "sent") {
  const workerApp = initializeWorkerApp({ projectId: app.options.projectId }, randomUUID());
  t.after(() => deleteWorkerApp(workerApp));
  const workerDb = getWorkerFirestore(workerApp);
  const sent = [];
  t.after(async () => {
    for (const doc of (await deliveries.where("eventId", "==", event.id).get()).docs) await doc.ref.delete();
    await db.collection("emailDeliveryControl").doc("resend").delete();
  });
  let offset = 0;
  for (let run = 0; run < 40; run += 1) {
    await runEmailQueue({
      db: workerDb, auth, appOrigin: emailOrigin, timeZone, clock: () => new Date(Date.now() + offset),
      resendLimits: { daily: 10_000, monthly: 10_000, requestsPerSecond: 10 },
      sleep: async () => {},
      sendEmail: async (message) => {
        const outcome = await sendEmail(message);
        if (outcome === "sent" && message.textContent.includes(event.id)) sent.push(message);
        return outcome;
      },
    });
    const [pending, queued] = await Promise.all([
      batches.where("eventId", "==", event.id).where("state", "==", "pending").count().get(),
      deliveries.where("eventId", "==", event.id).where("state", "==", "queued").count().get(),
    ]);
    if (pending.data().count + queued.data().count === 0) return sent;
    offset += 61_000; // Step past the pause that follows a provider retry.
  }
  assert.fail("The worker did not finish this event's email.");
}

const announcedTo = (sent) => sent.filter(({ subject }) => /announcement/.test(subject)).map(({ email }) => email).sort();

test("the worker emails only the guests fixed at publication, whatever changed before it ran", async (t) => {
  const [owner, author, canceled, blocked, rejoined, promoted] = await Promise.all(Array.from({ length: 6 }, () => signIn()));
  // Phone sign-ins read their code from a shared emulator list, so they run one at a time with fixed numbers.
  const [silent, late, changed] = [
    await signInByPhone({ line: "0191" }), await signInByPhone({ line: "0192" }), await signInByPhone({ line: "0193" }),
  ];
  t.after(() => Promise.all([silent, late, changed].map(({ uid }) => contacts.doc(uid).delete())));
  await Promise.all([silent, late].map(({ uid }) => contacts.doc(uid).delete()));
  await contacts.doc(changed.uid).set({ contactEmail: "old-address@example.test" });
  const [disabledBefore, disabledAfter] = await Promise.all([withEmail(t, { disabled: true }), withEmail(t)]);
  const event = await createEvent(t, owner.uid, { capacity: 9 });
  await addMember(event, author, { grants: ["postAnnouncements"] });
  for (const guest of [canceled, blocked, rejoined, silent, late, changed, disabledBefore, disabledAfter]) await addMember(event, guest);
  await addMember(event, promoted, { rsvpStatus: "waitlisted", waitlistPosition: 1 });

  const response = await publish(event, author, "Private gate code 4471");
  assert.deepEqual(Object.keys(response).sort(), ["id", "publishedAt", "text"]);

  // Everything below happens after publication and before the worker first runs.
  const ok = async (request) => { const result = await request; assert.ok(result.ok, await result.clone().text()); };
  await ok(call(`events/${event.id}/rsvp`, canceled, "DELETE"));
  await ok(call(`host/events/${event.id}/guests/${eventAccountKey(blocked.uid)}`, owner, "DELETE"));
  await ok(call(`events/${event.id}/rsvp`, rejoined, "DELETE"));
  await ok(call(`host/events/${event.id}/guests`, owner, "POST", { signIn: rejoined.email }));
  await ok(call("account/contact-email", late, "PATCH", { contactEmail: "first-address@example.test" }));
  await ok(call("account/contact-email", changed, "PATCH", { contactEmail: "new-address@example.test" }));
  await auth.updateUser(disabledAfter.uid, { disabled: true });
  const promotedRef = event.collection("participants").doc(eventAccountKey(promoted.uid));
  assert.equal((await promotedRef.get()).get("rsvpStatus"), "confirmed");

  const sent = await drain(t, event);
  assert.deepEqual(announcedTo(sent), [author.email, "new-address@example.test"].sort());
  assert.deepEqual(sent.filter(({ subject }) => /RSVP confirmed/.test(subject)).map(({ email }) => email).sort(),
    [promoted.email, rejoined.email].sort());
  for (const { deliveryId, ...message } of sent.filter(({ subject }) => /announcement/.test(subject))) {
    assert.equal((await deliveries.doc(deliveryId).get()).get("state"), "sent");
    assert.deepEqual(message, {
      email: message.email,
      subject: "Taal · New event announcement",
      textContent: `Announcement email event\n\nA new announcement is available.\n\nOpen the event in Taal: ${emailOrigin}/events/${event.id}`,
    });
  }

  const [batchDocs, deliveryDocs] = await Promise.all([batches, deliveries].map((ref) => ref.where("eventId", "==", event.id).get()));
  const stored = JSON.stringify([...batchDocs.docs, ...deliveryDocs.docs].map((doc) => doc.data()));
  assert.doesNotMatch(stored, /4471|Private gate|@example\.test|author|token|invite/i);

  // The next post reaches the guests who qualified since, and nobody gets the first one again.
  await publish(event, author, "Second post");
  assert.deepEqual(announcedTo(await drain(t, event)),
    [author.email, promoted.email, rejoined.email, "first-address@example.test", "new-address@example.test"].sort());
});

test("simultaneous posts wait for a confirmation and an update, and a retry never repeats a sent email", async (t) => {
  const [owner, added] = await Promise.all([signIn(), signIn()]);
  const event = await createEvent(t, owner.uid);
  const emails = Array.from({ length: 4 }, () => `${randomUUID()}@example.test`);
  for (const email of emails) await addMember(event, await createAccount(t, { email }));

  await Promise.all([publish(event, owner, "First of two"), publish(event, owner, "Second of two")]);
  const update = await call(`host/events/${event.id}/details`, owner, "PATCH", { location: "Private venue" });
  assert.equal(update.status, 200, await update.clone().text());
  const confirm = await call(`host/events/${event.id}/guests`, owner, "POST", { signIn: added.email });
  assert.equal(confirm.status, 200, await confirm.clone().text());

  let refusals = 0;
  const sent = await drain(t, event, async ({ subject, email }) => (
    /announcement/.test(subject) && email === emails[2] && refusals++ === 0 ? "retry" : "sent"
  ));
  assert.equal(refusals, 3, "refused once, then sent once for each post");
  const kinds = sent.map(({ subject }) => (/announcement/.test(subject) ? "announcement" : "first"));
  assert.deepEqual(kinds, [...Array(5).fill("first"), ...Array(8).fill("announcement")]);
  assert.deepEqual(announcedTo(sent), [...emails, ...emails].sort(), "each guest gets each post once; the added guest gets neither");
});

const linkedPlaylist = { id: "party", name: "Party", accountId: "account" };

test("closure validates opt-in and warns only for requested removal of a linked, disconnected playlist", async (t) => {
  const owner = await signIn();
  const event = await createEvent(t, owner.uid, { spotifyPlaylist: linkedPlaylist });
  const close = (target, body) => call(`host/events/${target.id}`, owner, "DELETE", body);
  for (const body of [null, [], { deletePlaylist: "true" }, { deletePlaylist: 1 }, { deletePlaylist: null },
    { deletePlaylist: true, playlistId: "a,b" }, { deletePlaylists: true }]) {
    assert.equal((await close(event, body)).status, 400);
  }
  assert.equal((await event.get()).get("closedAt"), undefined);
  await addMember(event, await withEmail(t));
  const response = await close(event, { deletePlaylist: true });
  assert.equal(response.status, 200);
  assert.equal((await response.json()).code, "playlist_removal_failed");
  assert.ok((await event.get()).get("closedAt"));
  assert.equal((await close(event, { deletePlaylist: true })).status, 204);
  assert.equal((await batches.where("eventId", "==", event.id).get()).size, 1);

  for (const body of [undefined, {}, { deletePlaylist: false }]) {
    const preserved = await createEvent(t, owner.uid, { spotifyPlaylist: linkedPlaylist });
    assert.equal((await close(preserved, body)).status, 204);
    assert.equal((await close(preserved, { deletePlaylist: true })).status, 204);
  }
  assert.equal((await close(await createEvent(t, owner.uid), { deletePlaylist: true })).status, 204);
});

test("only the winning closure removes the matching playlist after notices commit", async (t) => {
  const uid = randomUUID();
  const session = { uid, sessionKey: randomUUID() };
  const grant = db.collection("spotifyConnections").doc(uid);
  const host = db.collection("hostAccounts").doc(uid);
  const login = db.collection("authSessions").doc(session.sessionKey);
  t.after(() => Promise.all([grant.delete(), host.delete(), login.delete()]));
  const expiresAt = Timestamp.fromMillis(Date.now() + 3600000);
  await db.batch().create(host, {}).create(login, { uid, expiresAt }).create(grant, {
    accountId: linkedPlaylist.accountId, connectionId: randomUUID(), accessToken: "token", refreshToken: "refresh",
    accessTokenExpiresAt: expiresAt,
    scopes: ["playlist-read-private", "playlist-read-collaborative", "playlist-modify-private", "playlist-modify-public"],
  }).commit();

  const closure = new HostEventClosure(db);
  const config = { clientId: "test-client", clientSecret: "test-secret", redirectUri: appOrigin };
  const calls = [];
  for (const status of [200, 403, 429, 503]) {
    const event = await createEvent(t, uid, { spotifyPlaylist: linkedPlaylist });
    await addMember(event, await withEmail(t));
    const notices = batches.where("eventId", "==", event.id);
    let queuedBeforeRemoval = false;
    const send = async (url, options) => {
      calls.push(url.pathname);
      if (url.pathname === "/v1/me") return globalThis.Response.json({ account_id: "account", id: "user" });
      if (url.pathname === "/v1/playlists/party") {
        return globalThis.Response.json({ ...linkedPlaylist, owner: { id: "user" } });
      }
      queuedBeforeRemoval = (await notices.get()).size === 1;
      assert.equal(options.method, "DELETE");
      return new globalThis.Response(null, { status });
    };
    const close = () => closure.close(event.id, session, { config, send, expectedPlaylistId: "party" });
    const results = status === 200 ? await Promise.all([close(), close()]) : [await close(), await close()];
    assert.ok(queuedBeforeRemoval);
    assert.deepEqual(results.sort(), ["closed", status === 200 ? "closed" : "playlist_removal_failed"]);
    assert.deepEqual(calls.splice(0), ["/v1/me", "/v1/playlists/party", "/v1/me/library"]);
    const queued = await notices.get();
    assert.equal(queued.size, 1);
    assert.ok(queued.docs[0].get("createdAt").isEqual((await event.get()).get("closedAt")));
  }

  for (const change of [{ accountId: "different" }, { id: "replacement" }]) {
    const event = await createEvent(t, uid, { spotifyPlaylist: { ...linkedPlaylist, ...change } });
    const send = async (url) => { calls.push(url.pathname); };
    assert.equal(await closure.close(event.id, session, { config, send, expectedPlaylistId: "party" }),
      "playlist_removal_failed");
    assert.deepEqual(calls, []);
    assert.ok((await event.get()).get("closedAt"));
  }
});

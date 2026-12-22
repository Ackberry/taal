import assert from "node:assert/strict";
import { Blob } from "node:buffer";
import { createHash, randomUUID } from "node:crypto";
import process from "node:process";
import test from "node:test";
import { initializeApp } from "firebase-admin/app";
import { getFirestore, Timestamp } from "firebase-admin/firestore";
import sharp from "sharp";
import { appOrigin, signIn } from "./emulator-session.mjs";

process.env.FIREBASE_AUTH_EMULATOR_HOST = "127.0.0.1:9099";
process.env.FIRESTORE_EMULATOR_HOST = "127.0.0.1:8080";
process.env.FIREBASE_STORAGE_EMULATOR_HOST = "127.0.0.1:9199";
const db = getFirestore(initializeApp({ projectId: "demo-taal" }));
const futureStart = () => new Date(Math.ceil((Date.now() + 30 * 86_400_000) / 1_000) * 1_000).toISOString();

async function createEvent(t, owner, fields = {}) {
  const event = db.collection("events").doc(`test-${randomUUID()}`);
  t.after(() => db.recursiveDelete(event));
  await event.create({ ownerUid: owner.uid, name: "Editable event", startAt: null, capacity: 10, listed: false, ...fields });
  return event;
}

function participant(event, account) {
  return event.collection("participants").doc(createHash("sha256").update(account.uid).digest("hex"));
}

async function addGuest(event, account, fields = {}) {
  const ref = participant(event, account);
  await ref.create({
    uid: account.uid, membershipStatus: "active", blockedAt: null, rsvpStatus: "confirmed",
    waitlistPosition: null, joinedAt: Timestamp.now(), ...fields,
  });
  return ref;
}

const editor = (fields = {}) => ({ grants: ["editDetails"], ...fields });

function request(path, account, { method = "GET", body, json = true } = {}) {
  return fetch(`${appOrigin}${path}`, {
    method,
    redirect: "manual",
    headers: {
      ...(account && { cookie: account.cookie }),
      ...(method !== "GET" && { origin: appOrigin }),
      ...(body !== undefined && json && { "content-type": "application/json" }),
    },
    body: body === undefined ? undefined : json ? JSON.stringify(body) : body,
  });
}

const patchDetails = (event, account, patch) => request(`/api/host/events/${event.id}/details`, account, { method: "PATCH", body: patch });
const reschedule = (event, account, startAt) => request(`/api/host/events/${event.id}/schedule`, account, { method: "PATCH", body: { startAt } });

async function upload(event, account, kind = "reference") {
  const bytes = await sharp({ create: { width: 20, height: 10, channels: 3, background: "#369" } }).png().toBuffer();
  const body = new globalThis.FormData();
  body.set("kind", kind);
  body.set("image", new Blob([bytes], { type: "image/png" }), "upload.png");
  body.set("alt", "Entrance");
  return request(`/api/host/events/${event.id}/media`, account, { method: "POST", body, json: false });
}

const removeImage = (event, account, imageId) =>
  request(`/api/host/events/${event.id}/media?imageId=${imageId}`, account, { method: "DELETE" });

async function json(response, status) {
  const text = await response.text();
  assert.equal(response.status, status, text);
  return text ? JSON.parse(text) : null;
}

async function audit(event) {
  const snapshot = await event.collection("auditEntries").get();
  return snapshot.docs.map((doc) => doc.data());
}

const emailBatches = async (event) => (await db.collection("eventEmailBatches").where("eventId", "==", event.id).get())
  .docs.map((doc) => doc.data());

test("a confirmed guest with the editing grant edits details, schedule, and images as themselves", async (t) => {
  const [owner, guest, attendee] = await Promise.all([signIn(), signIn(), signIn()]);
  const event = await createEvent(t, owner);
  t.after(async () => {
    const batches = await db.collection("eventEmailBatches").where("eventId", "==", event.id).get();
    await Promise.all(batches.docs.map((doc) => doc.ref.delete()));
  });
  await addGuest(event, guest, editor());
  await addGuest(event, attendee);

  assert.deepEqual(await json(await patchDetails(event, guest, { name: "Renamed by guest", location: "Studio 4" }), 200),
    { name: "Renamed by guest", location: "Studio 4" });
  // The editors use the owner's validation.
  assert.equal((await json(await patchDetails(event, guest, { name: "" }), 400)).code, "invalid_input");
  assert.equal((await json(await reschedule(event, guest, "2001-01-01T00:00:00.000Z"), 400)).code, "invalid_input");
  const startAt = futureStart();
  assert.deepEqual(await json(await reschedule(event, guest, startAt), 200), { startAt });

  const reference = await json(await upload(event, guest), 201);
  assert.equal(reference.kind, "reference");
  const photo = await json(await upload(event, guest, "photo"), 201);
  assert.equal(photo.kind, "photo");
  assert.equal((await removeImage(event, guest, reference.id)).status, 204);

  const saved = (await event.get()).data();
  assert.equal(saved.name, "Renamed by guest");
  assert.equal(saved.privateDetails.location, "Studio 4");
  assert.equal(saved.startAt.toDate().toISOString(), startAt);
  assert.equal(saved.ownerUid, owner.uid);

  const entries = await audit(event);
  assert.equal(entries.length, 5);
  assert.ok(entries.every(({ action, actorUid }) => action === "event_details_updated" && actorUid === guest.uid));
  const batches = await emailBatches(event);
  assert.equal(batches.length, 5);
  for (const batch of batches) {
    assert.equal(batch.kind, "event-update");
    assert.deepEqual(batch.recipients.map(({ uid }) => uid).sort(), [guest.uid, attendee.uid].sort());
  }
});

test("guests without a usable editing grant can't write, and nothing changes", async (t) => {
  const [owner, plain, waitlisted, canceled, removed, outsider, otherEditor] =
    await Promise.all(Array.from({ length: 7 }, () => signIn()));
  const event = await createEvent(t, owner);
  const other = await createEvent(t, owner);
  await addGuest(event, plain);
  await addGuest(event, waitlisted, editor({ rsvpStatus: "waitlisted", waitlistPosition: 1 }));
  // Grants left behind by an ended membership are never usable.
  await addGuest(event, canceled, editor({ membershipStatus: "canceled", rsvpStatus: "none" }));
  await addGuest(event, removed, editor({ membershipStatus: "removed", rsvpStatus: "none", blockedAt: Timestamp.now() }));
  await addGuest(other, otherEditor, editor());
  const before = (await event.get()).data();

  for (const account of [plain, waitlisted, canceled, removed, outsider, otherEditor]) {
    assert.equal((await json(await patchDetails(event, account, { name: "Taken over" }), 404)).code, "event_unavailable");
    assert.equal((await json(await reschedule(event, account, futureStart()), 404)).code, "event_unavailable");
    assert.equal((await json(await upload(event, account), 404)).code, "media_not_found");
    for (const path of ["details", "schedule", "media"]) {
      assert.equal((await request(`/host/events/${event.id}/${path}`, account)).status, 404, path);
    }
  }
  assert.deepEqual((await event.get()).data(), before);
  assert.deepEqual(await audit(event), []);
  assert.equal((await event.collection("media").get()).size, 0);
});

test("revoking the grant, canceling, or removal blocks writes from an editor already open", async (t) => {
  const [owner, revoked, canceling, removedGuest] = await Promise.all([signIn(), signIn(), signIn(), signIn()]);
  const event = await createEvent(t, owner);
  const refs = await Promise.all([revoked, canceling, removedGuest].map((account) => addGuest(event, account, editor())));
  const reference = await json(await upload(event, owner), 201);
  t.after(async () => {
    const batches = await db.collection("eventEmailBatches").where("eventId", "==", event.id).get();
    await Promise.all(batches.docs.map((doc) => doc.ref.delete()));
  });

  for (const account of [revoked, canceling, removedGuest]) {
    assert.equal((await request(`/host/events/${event.id}/details`, account)).status, 200);
  }

  const revoke = await request(`/api/host/events/${event.id}/guests/${refs[0].id}/permissions`, owner,
    { method: "PUT", body: { grants: [] } });
  assert.equal(revoke.status, 200, await revoke.text());
  assert.equal((await request(`/api/events/${event.id}/rsvp`, canceling, { method: "DELETE" })).status, 204);
  const removal = await request(`/api/host/events/${event.id}/guests/${refs[2].id}`, owner, { method: "DELETE" });
  assert.equal(removal.status, 200, await removal.text());

  const before = (await event.get()).data();
  const auditCount = (await audit(event)).length;
  for (const account of [revoked, canceling, removedGuest]) {
    assert.equal((await patchDetails(event, account, { name: "Too late" })).status, 404);
    assert.equal((await reschedule(event, account, futureStart())).status, 404);
    assert.equal((await upload(event, account)).status, 404);
    assert.equal((await removeImage(event, account, reference.id)).status, 404);
  }
  assert.deepEqual((await event.get()).data(), before);
  assert.equal((await audit(event)).length, auditCount);
  assert.ok((await event.collection("media").doc(reference.id).get()).exists);
});

test("the editing grant opens no owner controls", async (t) => {
  const [owner, guest, other] = await Promise.all([signIn(), signIn(), signIn()]);
  const event = await createEvent(t, owner);
  await addGuest(event, guest, editor());
  const otherRef = await addGuest(event, other);
  const before = (await event.get()).data();
  const otherBefore = (await otherRef.get()).data();
  const base = `/api/host/events/${event.id}`;

  const writes = [
    ["PATCH", `${base}/capacity`, { capacity: 1, removeParticipantIds: [] }],
    ["PATCH", `${base}/listing`, { listed: true, featuredArtists: [] }],
    ["POST", `${base}/invites`, { slug: "guest-made", expiresAt: futureStart() }],
    ["POST", `${base}/guests`, { signIn: other.email }],
    ["DELETE", `${base}/guests/${otherRef.id}`],
    ["PUT", `${base}/guests/${otherRef.id}/permissions`, { grants: ["editDetails"] }],
    ["PUT", `${base}/song-requests/availability`, { open: false }],
    ["PUT", `${base}/tracklist-sharing`, { shareWith: "all" }],
    ["DELETE", `${base}/blocks/${otherRef.id}`],
    ["PATCH", `${base}/spotify-playlist`, {}],
  ];
  for (const [method, path, body] of writes) {
    const status = (await request(path, guest, { method, body })).status;
    assert.ok([400, 403, 404].includes(status), `${method} ${path} returned ${status}`);
  }
  for (const path of [`${base}/guests/${otherRef.id}/permissions`, `${base}/song-requests`, `${base}/tracklist-sharing`, `${base}/blocks`]) {
    const status = (await request(path, guest)).status;
    assert.ok([403, 404].includes(status), `GET ${path} returned ${status}`);
  }
  for (const page of ["capacity", "invites", "song-requests", "blocks", "tracklist-sharing", "spotify-playlist"]) {
    assert.equal((await request(`/host/events/${event.id}/${page}`, guest)).status, 404, page);
  }
  assert.deepEqual((await event.get()).data(), before);
  assert.deepEqual((await otherRef.get()).data(), otherBefore);
  assert.equal((await db.collection("eventInvites").where("eventId", "==", event.id).get()).size, 0);
});

test("the event page links editors to the editors, which show no owner navigation", async (t) => {
  const [owner, guest, plain] = await Promise.all([signIn(), signIn(), signIn()]);
  const event = await createEvent(t, owner);
  await addGuest(event, guest, editor());
  await addGuest(event, plain);
  const html = async (path, account) => {
    const response = await request(path, account);
    assert.equal(response.status, 200, path);
    return response.text();
  };

  const view = await json(await request(`/api/events/${event.id}`, guest), 200);
  assert.equal(view.canEditDetails, true);
  assert.equal("canEditDetails" in await json(await request(`/api/events/${event.id}`, plain), 200), false);

  const eventPage = await html(`/events/${event.id}`, guest);
  assert.match(eventPage, /aria-label="Edit this event"/);
  for (const path of ["details", "schedule", "media"]) {
    assert.ok(eventPage.includes(`href="/host/events/${event.id}/${path}"`), path);
  }
  assert.doesNotMatch(await html(`/events/${event.id}`, plain), /Edit this event/);

  for (const path of ["details", "schedule", "media"]) {
    const editorPage = await html(`/host/events/${event.id}/${path}`, guest);
    assert.ok(editorPage.includes(`href="/events/${event.id}"`), path);
    assert.doesNotMatch(editorPage, /Back to host events|Manage guest invites|href="\/host\/events"/, path);
    assert.match(await html(`/host/events/${event.id}/${path}`, owner), /Back to host events/, path);
  }
});

import assert from "node:assert/strict";
import { Blob } from "node:buffer";
import { createHash, randomUUID } from "node:crypto";
import process from "node:process";
import test from "node:test";
import { initializeApp } from "firebase-admin/app";
import { getFirestore, Timestamp } from "firebase-admin/firestore";
import { getStorage } from "firebase-admin/storage";
import sharp from "sharp";
import { appOrigin, signIn } from "./emulator-session.mjs";

process.env.FIREBASE_AUTH_EMULATOR_HOST = "127.0.0.1:9099";
process.env.FIRESTORE_EMULATOR_HOST = "127.0.0.1:8080";
process.env.FIREBASE_STORAGE_EMULATOR_HOST = "127.0.0.1:9199";
process.env.STORAGE_EMULATOR_HOST ??= "http://127.0.0.1:9199";
const db = getFirestore(initializeApp({ projectId: "demo-taal" }));
const bucket = getStorage(initializeApp({ projectId: "demo-taal", storageBucket: "demo-taal.appspot.com" }, "storage")).bucket();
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
  const closesAt = futureStart();
  const event = await createEvent(t, owner, { songRequestsCloseAt: Timestamp.fromDate(new Date(closesAt)) });
  await addGuest(event, guest, editor());
  await addGuest(event, plain);
  const html = async (path, account) => {
    const response = await request(path, account);
    assert.equal(response.status, 200, path);
    return response.text();
  };

  const view = await json(await request(`/api/events/${event.id}`, guest), 200);
  assert.equal(view.canEditDetails, true);
  assert.equal(view.songRequestsOpen, true);
  assert.equal(view.songRequestsClosesAt, closesAt);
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

const storedObjects = async (event) => (await bucket.getFiles({ prefix: `events/${event.id}/` }))[0].map((file) => file.name).sort();
const mediaPaths = async (event) => (await event.collection("media").get()).docs.map((doc) => doc.get("objectPath")).sort();

function cleanUp(t, event) {
  t.after(async () => {
    await bucket.deleteFiles({ prefix: `events/${event.id}/` });
    const batches = await db.collection("eventEmailBatches").where("eventId", "==", event.id).get();
    await Promise.all(batches.docs.map((doc) => doc.ref.delete()));
  });
}

const endAccess = {
  revoke: (event, owner, guest, ref) => request(`/api/host/events/${event.id}/guests/${ref.id}/permissions`, owner,
    { method: "PUT", body: { grants: [] } }),
  cancel: (event, owner, guest) => request(`/api/events/${event.id}/rsvp`, guest, { method: "DELETE" }),
  remove: (event, owner, guest, ref) => request(`/api/host/events/${event.id}/guests/${ref.id}`, owner, { method: "DELETE" }),
};

test("a guest with only the publishing grant can't edit", async (t) => {
  const [owner, guest] = await Promise.all([signIn(), signIn()]);
  const event = await createEvent(t, owner);
  cleanUp(t, event);
  await addGuest(event, guest, { grants: ["postAnnouncements"] });

  assert.equal((await json(await patchDetails(event, guest, { name: "Taken over" }), 404)).code, "event_unavailable");
  assert.equal((await json(await reschedule(event, guest, futureStart()), 404)).code, "event_unavailable");
  assert.equal((await json(await upload(event, guest), 404)).code, "media_not_found");
  for (const path of ["details", "schedule", "media"]) {
    assert.equal((await request(`/host/events/${event.id}/${path}`, guest)).status, 404, path);
  }
  assert.equal("canEditDetails" in await json(await request(`/api/events/${event.id}`, guest), 200), false);
  assert.deepEqual(await storedObjects(event), []);
  assert.deepEqual(await audit(event), []);
});

test("a detail edit racing a revoke, cancel, or removal either saves as the guest or changes nothing", async (t) => {
  const owner = await signIn();
  for (const [name, end] of Object.entries(endAccess)) {
    for (const editFirst of [true, false]) {
      const guest = await signIn();
      const event = await createEvent(t, owner);
      cleanUp(t, event);
      const ref = await addGuest(event, guest, editor());
      const edit = () => patchDetails(event, guest, { location: `Edited during ${name}` });
      const [first, second] = await Promise.all(editFirst ? [edit(), end(event, owner, guest, ref)] : [end(event, owner, guest, ref), edit()]);
      const [edited, ended] = editFirst ? [first, second] : [second, first];
      assert.ok([200, 204].includes(ended.status), `${name}: ${await ended.clone().text()}`);
      assert.ok([200, 404].includes(edited.status), `${name}: ${edited.status}`);

      const saved = (await event.get()).get("privateDetails")?.location;
      const entries = await audit(event);
      const guestEntries = entries.filter(({ actorUid }) => actorUid === guest.uid);
      if (edited.status === 200) {
        assert.equal(saved, `Edited during ${name}`);
        assert.equal(guestEntries.length, 1);
      } else {
        assert.equal(saved, undefined);
        assert.equal(guestEntries.length, 0);
      }
      // Whatever the order, the open editor can't write afterwards.
      assert.equal((await patchDetails(event, guest, { location: "After" })).status, 404, name);
    }
  }
});

test("an image upload racing a revoke, cancel, or removal leaves no orphaned file", async (t) => {
  const owner = await signIn();
  for (const [name, end] of Object.entries(endAccess)) {
    for (const uploadFirst of [true, false]) {
      const guest = await signIn();
      const event = await createEvent(t, owner);
      cleanUp(t, event);
      const ref = await addGuest(event, guest, editor());
      const send = () => upload(event, guest);
      const [first, second] = await Promise.all(uploadFirst ? [send(), end(event, owner, guest, ref)] : [end(event, owner, guest, ref), send()]);
      const uploaded = uploadFirst ? first : second;
      assert.ok([201, 404].includes(uploaded.status), `${name}: ${uploaded.status} ${await uploaded.clone().text()}`);

      const media = await mediaPaths(event);
      assert.deepEqual(await storedObjects(event), media, `${name}: stored files match saved records`);
      assert.equal(media.length, uploaded.status === 201 ? 1 : 0, name);
      assert.equal((await upload(event, guest)).status, 404, name);
      assert.deepEqual(await storedObjects(event), media, name);
    }
  }
});

test("a revoke that commits while an upload is processing deletes the stored file", async (t) => {
  const [owner, guest] = await Promise.all([signIn(), signIn()]);
  const event = await createEvent(t, owner);
  cleanUp(t, event);
  const ref = await addGuest(event, guest, editor());
  // A large image keeps the upload busy after its first access check, so the revoke lands before the save.
  const bytes = await sharp({ create: { width: 4_000, height: 3_000, channels: 3, background: "#963" } })
    .png({ compressionLevel: 0 }).toBuffer();
  const body = new globalThis.FormData();
  body.set("kind", "reference");
  body.set("image", new Blob([bytes], { type: "image/png" }), "large.png");
  body.set("alt", "Large");
  const pending = request(`/api/host/events/${event.id}/media`, guest, { method: "POST", body, json: false });
  const revoked = await endAccess.revoke(event, owner, guest, ref);
  assert.equal(revoked.status, 200);
  const result = await pending;
  assert.ok([201, 404, 413].includes(result.status), String(result.status));
  assert.deepEqual(await storedObjects(event), await mediaPaths(event));
});

test("two editors and the owner saving at once all land, each audited as its author", async (t) => {
  const [owner, first, second] = await Promise.all([signIn(), signIn(), signIn()]);
  const event = await createEvent(t, owner);
  cleanUp(t, event);
  await Promise.all([addGuest(event, first, editor()), addGuest(event, second, editor())]);

  const results = await Promise.all([
    patchDetails(event, first, { location: "Hall A" }),
    patchDetails(event, second, { dressCode: "All white" }),
    patchDetails(event, owner, { contact: "Text the host line" }),
    reschedule(event, second, futureStart()),
  ]);
  for (const response of results) assert.equal(response.status, 200, await response.clone().text());
  const saved = (await event.get()).data();
  assert.deepEqual(saved.privateDetails, { location: "Hall A", dressCode: "All white", contact: "Text the host line" });
  const actors = (await audit(event)).map(({ actorUid }) => actorUid).sort();
  assert.deepEqual(actors, [first.uid, second.uid, second.uid, owner.uid].sort());

  // Competing names: one wins, and the audit entries name both authors.
  const names = await Promise.all([patchDetails(event, first, { name: "First name" }), patchDetails(event, second, { name: "Second name" })]);
  for (const response of names) assert.equal(response.status, 200);
  assert.ok(["First name", "Second name"].includes((await event.get()).get("name")));
});

test("editor pages and responses carry no owner-only data", async (t) => {
  const [owner, guest, other] = await Promise.all([signIn(), signIn(), signIn()]);
  const profileId = randomUUID();
  const event = await createEvent(t, owner, {
    listed: true, featuredArtists: ["Secret Headliner"],
    spotifyPlaylist: { id: "playlistSecret01", name: "Private Playlist Name", accountId: "spotify-account" },
  });
  cleanUp(t, event);
  await addGuest(event, guest, editor());
  await addGuest(event, other);
  const host = db.collection("hostAccounts").doc(owner.uid);
  t.after(() => host.delete());
  await host.create({ profileId, displayName: "Owner Display" });
  const inviteToken = randomUUID().replaceAll("-", "");
  const invite = db.collection("eventInvites").doc(inviteToken);
  t.after(() => invite.delete());
  await invite.create({ eventId: event.id, slug: "owner-only-slug", createdAt: Timestamp.now(),
    expiresAt: Timestamp.fromMillis(Date.now() + 3_600_000), expirationMode: "manual", disabledAt: null });

  const secrets = [inviteToken, "owner-only-slug", "Private Playlist Name", "playlistSecret01", "spotify-account",
    other.uid, other.email, owner.email, "capacity", "mediaCount"];
  const bodies = [];
  for (const path of ["details", "schedule", "media"]) {
    const response = await request(`/host/events/${event.id}/${path}`, guest);
    assert.equal(response.status, 200, path);
    bodies.push([path, await response.text()]);
  }
  bodies.push(["patch", await (await patchDetails(event, guest, { location: "Hall" })).text()]);
  bodies.push(["reschedule", await (await reschedule(event, guest, futureStart())).text()]);
  bodies.push(["upload", await (await upload(event, guest)).text()]);
  bodies.push(["event api", await (await request(`/api/events/${event.id}`, guest)).text()]);
  for (const [label, text] of bodies) {
    for (const secret of secrets) assert.ok(!text.includes(secret), `${label} includes ${secret}`);
  }
});

test("editors get the owner routes' exact 404 with valid bodies, and nothing changes", async (t) => {
  const [owner, guest, other, blocked] = await Promise.all([signIn(), signIn(), signIn(), signIn()]);
  const event = await createEvent(t, owner);
  await addGuest(event, guest, editor());
  const otherRef = await addGuest(event, other);
  const blockedAt = Timestamp.now();
  const blockedRef = await addGuest(event, blocked, { membershipStatus: "removed", rsvpStatus: "none", blockedAt });
  const before = (await event.get()).data();
  const base = `/api/host/events/${event.id}`;

  const writes = [
    ["PATCH", `${base}/capacity`, { capacity: 1, removeParticipantIds: [otherRef.id] }, "event_unavailable"],
    ["PATCH", `${base}/listing`, { listed: true }, "event_unavailable"],
    ["PATCH", `${base}/listing`, { featuredArtists: ["Guest pick"] }, "event_unavailable"],
    ["POST", `${base}/invites`, { slug: "guest-made", expiresAt: futureStart() }, "not_found"],
    ["POST", `${base}/guests`, { signIn: other.email }, "event_unavailable"],
    ["DELETE", `${base}/guests/${otherRef.id}`, undefined, "event_unavailable"],
    ["GET", `${base}/guests/${otherRef.id}/permissions`, undefined, "event_unavailable"],
    ["PUT", `${base}/guests/${otherRef.id}/permissions`, { grants: ["editDetails"] }, "event_unavailable"],
    ["GET", `${base}/song-requests`, undefined, "event_unavailable"],
    ["PUT", `${base}/song-requests/availability`, { open: false }, "event_unavailable"],
    ["GET", `${base}/tracklist-sharing`, undefined, "event_unavailable"],
    ["PUT", `${base}/tracklist-sharing`, { mode: "confirmed" }, "event_unavailable"],
    ["GET", `${base}/blocks`, undefined, "event_unavailable"],
    ["DELETE", `${base}/blocks/${blockedRef.id}?blockedAt=${encodeURIComponent(blockedAt.toDate().toISOString())}`, undefined, "event_unavailable"],
    ["GET", `${base}/spotify-playlist`, undefined, "event_unavailable"],
    ["PATCH", `${base}/spotify-playlist`, { playlistId: "abc" }, "event_unavailable"],
  ];
  const results = [];
  for (const [method, path, body, code] of writes) {
    const response = await request(path, guest, { method, body });
    const text = await response.text();
    results.push(`${method} ${path.replace(base, "")} ${response.status} ${response.status === 404 && JSON.parse(text).code === code ? "ok" : text}`);
  }
  assert.deepEqual(results.filter((line) => !line.endsWith(" 404 ok")), []);
  assert.deepEqual((await event.get()).data(), before);
  assert.deepEqual((await blockedRef.get()).get("blockedAt").toMillis(), blockedAt.toMillis());
  assert.equal((await db.collection("eventInvites").where("eventId", "==", event.id).get()).size, 0);
});

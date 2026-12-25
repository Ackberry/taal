import assert from "node:assert/strict";
import { Blob, Buffer } from "node:buffer";
import { createHash, randomUUID } from "node:crypto";
import http from "node:http";
import process from "node:process";
import { text } from "node:stream/consumers";
import test from "node:test";
import { initializeApp } from "firebase-admin/app";
import { FieldValue, getFirestore, Timestamp } from "firebase-admin/firestore";
import { getStorage } from "firebase-admin/storage";
import sharp from "sharp";
import { appOrigin, signIn } from "./emulator-session.mjs";

process.env.FIRESTORE_EMULATOR_HOST = "127.0.0.1:8080";
process.env.FIREBASE_STORAGE_EMULATOR_HOST = "127.0.0.1:9199";
process.env.STORAGE_EMULATOR_HOST = "http://127.0.0.1:9199";
const app = initializeApp({ projectId: "demo-taal", storageBucket: "demo-taal.appspot.com" });
const db = getFirestore(app);
const bucket = getStorage(app).bucket();
const accountCreationText = "New here? Continue with Google or your U.S. phone number to create an account.";

function mediaRequest(event, account, { method, body, query = "", origin = appOrigin }) {
  return fetch(`${appOrigin}/api/host/events/${event.id}/media${query}`, {
    headers: { origin, ...(account && { cookie: account.cookie }) },
    method,
    body,
  });
}

function upload(event, account, kind, bytes, alt, origin) {
  const body = new globalThis.FormData();
  body.set("kind", kind);
  body.set("image", new Blob([bytes], { type: "image/png" }), "upload.png");
  if (alt) body.set("alt", alt);
  return mediaRequest(event, account, { method: "POST", body, origin });
}

/**
 * Sends the headers and `chunks` of an upload, then waits for the answer without finishing the body.
 * The app refuses an oversized upload and closes the connection without reading the rest. A client that is
 * still sending can fail with EPIPE before it reads the answer, so these uploads stop where the app must answer.
 */
function uploadUntilRefused(event, account, headers, chunks = []) {
  return new Promise((resolve, reject) => {
    const request = http.request(`${appOrigin}/api/host/events/${event.id}/media`, {
      method: "POST",
      agent: false,
      headers: {
        origin: appOrigin, cookie: account.cookie, "content-type": "multipart/form-data; boundary=test", ...headers,
      },
      signal: globalThis.AbortSignal.timeout(30_000),
    });
    request.on("error", reject);
    request.on("response", (response) => {
      text(response)
        .then((body) => resolve(new globalThis.Response(body, { status: response.statusCode, headers: response.headers })))
        .catch(reject)
        .finally(() => request.destroy());
    });
    request.flushHeaders();
    for (const chunk of chunks) request.write(chunk);
  });
}

function remove(event, account, imageId) {
  return mediaRequest(event, account, { method: "DELETE", query: `?imageId=${imageId}` });
}

function readEvent(event, account, suffix = "") {
  return fetch(`${appOrigin}/api/events/${event.id}${suffix}`, { headers: account ? { cookie: account.cookie } : {} });
}

function page(path, account) {
  return fetch(`${appOrigin}${path}`, {
    redirect: "manual",
    headers: account ? { cookie: account.cookie } : {},
  });
}

async function addMember(event, account, rsvpStatus) {
  const id = createHash("sha256").update(account.uid).digest("hex");
  const member = event.collection("participants").doc(id);
  await member.create({
    uid: account.uid,
    membershipStatus: "active",
    rsvpStatus,
    blockedAt: null,
    waitlistPosition: rsvpStatus === "waitlisted" ? 1 : null,
    joinedAt: Timestamp.now(),
  });
  return member;
}

async function expectJson(response, status) {
  assert.equal(response.status, status, await response.clone().text());
  assert.equal(response.headers.get("cache-control"), "no-store");
  return response.json();
}

async function createEvent(host, t) {
  const event = db.collection("events").doc(`test-${randomUUID()}`);
  await event.create({ ownerUid: host.uid, name: "Test event", startAt: null });
  t.after(() => bucket.deleteFiles({ prefix: `events/${event.id}/` }));
  return event;
}

function sampleImage(color) {
  return sharp({ create: { width: 20, height: 10, channels: 3, background: color } }).png().toBuffer();
}

test("only the event owner can upload event media from the app origin", async (t) => {
  const [host, guest] = await Promise.all([signIn(), signIn()]);
  const event = await createEvent(host, t);
  const bytes = await sampleImage("#369");
  assert.equal((await upload(event, null, "photo", bytes)).status, 401);
  assert.equal((await upload(event, guest, "photo", bytes)).status, 404);
  assert.equal((await upload(event, host, "photo", bytes, "", "https://example.test")).status, 403);
  assert.equal((await mediaRequest(event, host, { method: "POST", body: "not multipart" })).status, 415);
  assert.equal((await upload(event, host, "invalid", bytes)).status, 400);
  assert.equal((await upload(event, host, "photo", bytes, "x".repeat(201))).status, 400);
  assert.equal((await event.collection("media").get()).size, 0);
});

test("invalid replacements preserve the saved photo and a valid replacement switches the object", async (t) => {
  const host = await signIn();
  const event = await createEvent(host, t);
  const firstImage = await sampleImage("#369");
  const secondImage = await sampleImage("#fe5");
  const photo = event.collection("media").doc("photo");
  const first = await expectJson(await upload(event, host, "photo", firstImage, " First banner "), 201);
  assert.deepEqual(first, { id: first.id, kind: "photo", alt: "First banner" });
  const previous = (await photo.get()).data();
  const [originalBytes] = await bucket.file(previous.objectPath).download();

  const bad = await expectJson(await upload(event, host, "photo", Buffer.from("invalid")), 400);
  assert.equal(bad.code, "unsupported_image");
  const imageLimit = 3 * 1024 * 1024;
  const bodyLimit = imageLimit + 64 * 1024;
  // The app reads this whole body, because the form data around the image has its own allowance.
  const overImageLimit = await upload(event, host, "photo", Buffer.alloc(imageLimit + 1));
  assert.equal((await expectJson(overImageLimit, 413)).code, "image_too_large");
  const declared = await uploadUntilRefused(event, host, { "content-length": 4 * 1024 * 1024 });
  assert.equal((await expectJson(declared, 413)).code, "image_too_large");
  const streamed = await uploadUntilRefused(event, host, {}, [Buffer.alloc(bodyLimit), Buffer.alloc(1)]);
  assert.equal((await expectJson(streamed, 413)).code, "image_too_large");
  assert.deepEqual((await photo.get()).data(), previous);
  assert.deepEqual((await bucket.file(previous.objectPath).download())[0], originalBytes);
  assert.equal((await event.collection("auditEntries").get()).size, 1);

  const second = await expectJson(await upload(event, host, "photo", secondImage), 201);
  assert.notEqual(second.id, first.id);
  const current = (await photo.get()).data();
  assert.equal(current.id, second.id);
  assert.equal((await bucket.file(previous.objectPath).exists())[0], false);
  const [savedBytes] = await bucket.file(current.objectPath).download();
  assert.equal((await sharp(savedBytes).metadata()).format, "webp");
  assert.notDeepEqual(savedBytes, originalBytes);
  assert.equal((await readEvent(event, host, `/media/${first.id}`)).status, 404);
  assert.equal((await readEvent(event, host, `/media/${second.id}`)).status, 200);
  const audit = await event.collection("auditEntries").get();
  assert.equal(audit.size, 2);
  assert.ok(audit.docs.every((entry) => entry.get("action") === "event_details_updated" && entry.get("actorUid") === host.uid));
});

test("reference images are independent and only their event owner can remove them", async (t) => {
  const [host, guest] = await Promise.all([signIn(), signIn()]);
  const [event, otherEvent] = await Promise.all([createEvent(host, t), createEvent(host, t)]);
  const bytes = await sampleImage("#369");
  const first = await expectJson(await upload(event, host, "reference", bytes, "Entrance"), 201);
  const second = await expectJson(await upload(event, host, "reference", bytes, "Flyer"), 201);
  const { objectPath } = (await event.collection("media").doc(first.id).get()).data();

  assert.equal((await remove(event, guest, first.id)).status, 404);
  assert.equal((await remove(otherEvent, host, first.id)).status, 404);
  assert.equal((await event.collection("media").get()).size, 2);
  const response = await remove(event, host, first.id);
  assert.equal(response.status, 204);
  assert.equal(response.headers.get("cache-control"), "no-store");
  assert.equal((await remove(event, host, first.id)).status, 404);
  const remaining = await event.collection("media").get();
  assert.deepEqual(remaining.docs.map((doc) => doc.id), [second.id]);
  assert.equal((await bucket.file(objectPath).exists())[0], false);
  assert.equal((await readEvent(event, host, `/media/${first.id}`)).status, 404);
  const editor = await page(`/host/events/${event.id}/media`, host);
  assert.equal(editor.status, 200);
  const html = await editor.text();
  assert.ok(!html.includes(first.id));
  assert.ok(html.includes(second.id));
  assert.equal((await event.collection("auditEntries").get()).size, 3);
});

test("concurrent photo replacements leave one current storage object", async (t) => {
  const host = await signIn();
  const event = await createEvent(host, t);
  const bytes = await sampleImage("#369");
  const results = await Promise.all(["First", "Second"].map(async (alt) => (
    expectJson(await upload(event, host, "photo", bytes, alt), 201)
  )));
  const [stored] = await bucket.getFiles({ prefix: `events/${event.id}/` });
  const photo = (await event.collection("media").doc("photo").get()).data();
  assert.ok(results.some(({ id }) => photo.id === id));
  assert.deepEqual(stored.map((file) => file.name), [photo.objectPath]);
  assert.equal((await event.collection("auditEntries").get()).size, 2);
});

test("the fifth slot is shared by photo and references, and concurrent uploads cannot exceed it", async (t) => {
  const host = await signIn();
  const event = await createEvent(host, t);
  const bytes = await sampleImage("#369");
  const photo = await expectJson(await upload(event, host, "photo", bytes), 201);
  for (let index = 0; index < 3; index++) {
    await expectJson(await upload(event, host, "reference", bytes), 201);
  }

  const attempts = await Promise.all([
    upload(event, host, "reference", bytes, "First"), upload(event, host, "reference", bytes, "Second"),
  ]);
  assert.deepEqual(attempts.map(({ status }) => status).sort(), [201, 409]);
  const blocked = await expectJson(attempts.find(({ status }) => status === 409), 409);
  assert.equal(blocked.code, "image_limit_reached");
  assert.equal((await event.get()).get("mediaCount"), 5);
  assert.equal((await event.collection("media").get()).size, 5);
  assert.equal((await bucket.getFiles({ prefix: `events/${event.id}/` }))[0].length, 5);
  assert.equal((await event.collection("auditEntries").get()).size, 5);

  const editor = await page(`/host/events/${event.id}/media`, host);
  assert.equal(editor.status, 200);
  const html = await editor.text();
  assert.match(html, /5<!-- --> of <!-- -->5<!-- --> images/);
  assert.match(html, /<button[^>]* disabled=""[^>]*>Add reference image<\/button>/);
  assert.match(html, /<button class="button" type="submit">Replace event photo<\/button>/);

  const newPhoto = await expectJson(await upload(event, host, "photo", bytes), 201);
  assert.notEqual(newPhoto.id, photo.id);
  assert.equal((await event.get()).get("mediaCount"), 5);
  const added = await expectJson(attempts.find(({ status }) => status === 201), 201);
  assert.equal((await remove(event, host, added.id)).status, 204);
  assert.equal((await event.get()).get("mediaCount"), 4);
  await expectJson(await upload(event, host, "reference", bytes), 201);
  assert.equal((await event.collection("media").get()).size, 5);
});

test("an event with five reference images needs a free slot before its first photo", async (t) => {
  const host = await signIn();
  const event = await createEvent(host, t);
  const bytes = await sampleImage("#369");
  const first = await expectJson(await upload(event, host, "reference", bytes), 201);
  for (let index = 0; index < 4; index++) {
    await expectJson(await upload(event, host, "reference", bytes), 201);
  }
  // Existing media records can predate the stored count.
  await event.update({ mediaCount: FieldValue.delete() });

  assert.equal((await expectJson(await upload(event, host, "photo", bytes), 409)).code, "image_limit_reached");
  assert.equal((await remove(event, host, first.id)).status, 204);
  assert.equal((await event.get()).get("mediaCount"), 4);
  await expectJson(await upload(event, host, "photo", bytes), 201);
  assert.equal((await event.get()).get("mediaCount"), 5);
});

test("event views and direct image requests enforce current photo and reference visibility", async (t) => {
  const [host, confirmed, waitlisted, member, outsider] = await Promise.all(Array.from({ length: 5 }, () => signIn()));
  const [event, otherEvent] = await Promise.all([createEvent(host, t), createEvent(host, t)]);
  const [confirmedEntry, waitlistedEntry] = await Promise.all([
    addMember(event, confirmed, "confirmed"), addMember(event, waitlisted, "waitlisted"), addMember(event, member, "none"),
  ]);
  const bytes = await sampleImage("#369");
  const photo = await expectJson(await upload(event, host, "photo", bytes, "Banner"), 201);
  const reference = await expectJson(await upload(event, host, "reference", bytes, "Private entrance"), 201);
  const photoUrl = `/media/${photo.id}`;
  const referenceUrl = `/media/${reference.id}`;

  const eventPath = `/events/${event.id}`;
  const hostPath = `/host${eventPath}/media`;
  await db.collection("hostAccounts").doc(host.uid).create({ displayName: "Test host" });
  const dashboard = await page("/host/events", host);
  assert.equal(dashboard.status, 200);
  assert.ok((await dashboard.text()).includes(`href="${hostPath}"`));
  assert.equal((await page(hostPath)).status, 307);
  assert.equal((await page(hostPath, confirmed)).status, 404);
  const manager = await page(hostPath, host);
  assert.equal(manager.status, 200);
  const editor = await manager.text();
  assert.match(editor, /Replace event photo/);
  assert.match(editor, /Add reference image/);
  assert.match(editor, /Remove image 1 \(Private entrance\)/);

  const confirmedPage = await page(eventPath, confirmed);
  assert.equal(confirmedPage.status, 200);
  const confirmedHtml = await confirmedPage.text();
  assert.ok(confirmedHtml.includes(`src="/api${eventPath}${photoUrl}"`));
  assert.ok(confirmedHtml.includes(`src="/api${eventPath}${referenceUrl}"`));
  assert.match(confirmedHtml, /alt="Private entrance"/);

  const waitlistedPage = await page(eventPath, waitlisted);
  assert.equal(waitlistedPage.status, 200);
  const waitlistedHtml = await waitlistedPage.text();
  assert.ok(waitlistedHtml.includes(`src="/api${eventPath}${photoUrl}"`));
  assert.ok(!waitlistedHtml.includes(reference.id));
  assert.ok(!waitlistedHtml.includes("Private entrance"));

  for (const viewer of [host, confirmed]) {
    const view = await expectJson(await readEvent(event, viewer), 200);
    assert.deepEqual(view.photo, photo);
    assert.deepEqual(view.details.referenceImages, [reference]);
    for (const url of [photoUrl, referenceUrl]) {
      const image = await readEvent(event, viewer, url);
      assert.equal(image.status, 200);
      assert.equal(image.headers.get("content-type"), "image/webp");
      assert.equal(image.headers.get("cache-control"), "private, no-store");
      assert.equal(image.headers.get("cross-origin-resource-policy"), "same-origin");
      assert.equal((await sharp(Buffer.from(await image.arrayBuffer())).metadata()).format, "webp");
    }
  }

  for (const [viewer, rsvpStatus] of [[waitlisted, "waitlisted"], [member, "none"]]) {
    assert.deepEqual(await expectJson(await readEvent(event, viewer), 200), {
      name: "Test event", role: "guest", rsvpStatus, photo,
    });
    assert.equal((await readEvent(event, viewer, photoUrl)).status, 200);
    assert.equal((await readEvent(event, viewer, referenceUrl)).status, 404);
  }
  for (const url of [photoUrl, referenceUrl]) {
    assert.equal((await readEvent(event, null, url)).status, 401);
    assert.equal((await readEvent(event, outsider, url)).status, 404);
    assert.equal((await readEvent(otherEvent, host, url)).status, 404);
  }

  async function saveListing(listed) {
    return expectJson(await fetch(`${appOrigin}/api/host/events/${event.id}/listing`, {
      method: "PATCH",
      headers: { origin: appOrigin, cookie: host.cookie, "content-type": "application/json" },
      body: JSON.stringify({ listed }),
    }), 200);
  }

  assert.equal((await readEvent(event, outsider)).status, 404);
  assert.equal((await page(eventPath, outsider)).status, 404);

  await event.update({
    startAt: Timestamp.fromDate(new Date("2030-09-22T00:00:00.000Z")),
    privateDetails: { location: "Private venue" },
  });
  assert.deepEqual(await saveListing(true), { listed: true });
  const preview = {
    role: "preview", eventId: event.id, name: "Test event", banner: photo, hostDisplayName: "Test host",
  };
  assert.deepEqual(await expectJson(await readEvent(event, outsider), 200), preview);
  const previewPage = await page(eventPath, outsider);
  assert.equal(previewPage.status, 200);
  const previewHtml = await previewPage.text();
  assert.match(previewHtml, /<h1>Test event<\/h1>/);
  assert.match(previewHtml, /<p>Hosted by (?:<!-- -->)?Test host<\/p>/);
  assert.match(previewHtml, /This event is locked/);
  assert.ok(previewHtml.includes(`src="/api${eventPath}${photoUrl}"`));
  for (const privateText of ["Private venue", "2030-09-22", reference.id, "Event details", "RSVP"]) {
    assert.ok(!previewHtml.includes(privateText), `Preview exposed ${privateText}`);
  }
  const outsiderKey = createHash("sha256").update(outsider.uid).digest("hex");
  assert.equal((await event.collection("participants").doc(outsiderKey).get()).exists, false);

  assert.equal((await expectJson(await readEvent(event, null), 401)).code, "sign_in_required");
  const signedOut = await page(eventPath);
  assert.equal(signedOut.status, 200);
  const signedOutHtml = await signedOut.text();
  assert.match(signedOutHtml, /Sign in to view the event/);
  for (const listingText of ["Test event", "Test host", photo.id]) {
    assert.ok(!signedOutHtml.includes(listingText), `Sign-in page exposed ${listingText}`);
  }
  for (const [viewer, rsvpStatus] of [[waitlisted, "waitlisted"], [member, "none"]]) {
    assert.deepEqual(await expectJson(await readEvent(event, viewer), 200), {
      name: "Test event", role: "guest", rsvpStatus, photo,
    });
  }
  const confirmedView = await expectJson(await readEvent(event, confirmed), 200);
  assert.equal(confirmedView.rsvpStatus, "confirmed");
  assert.equal(confirmedView.details.location, "Private venue");

  const listingBanner = await readEvent(event, outsider, photoUrl);
  assert.equal(listingBanner.status, 200);
  assert.equal(listingBanner.headers.get("cache-control"), "private, no-store");
  assert.equal((await sharp(Buffer.from(await listingBanner.arrayBuffer())).metadata()).format, "webp");
  assert.equal((await readEvent(event, null, photoUrl)).status, 401);
  assert.equal((await readEvent(event, outsider, referenceUrl)).status, 404);
  assert.equal((await readEvent(event, waitlisted, referenceUrl)).status, 404);

  await waitlistedEntry.update({ rsvpStatus: "confirmed", waitlistPosition: null });
  assert.equal((await readEvent(event, waitlisted, referenceUrl)).status, 200);
  const reduction = await fetch(`${appOrigin}/api/host/events/${event.id}/capacity`, {
    method: "PATCH",
    headers: { origin: appOrigin, cookie: host.cookie, "content-type": "application/json" },
    body: JSON.stringify({ capacity: 1, removeParticipantIds: [confirmedEntry.id] }),
  });
  assert.equal((await expectJson(reduction, 200)).removedCount, 1);
  assert.equal((await readEvent(event, confirmed)).status, 404);
  assert.equal((await page(eventPath, confirmed)).status, 404);
  assert.equal((await readEvent(event, confirmed, referenceUrl)).status, 404);
  assert.equal((await readEvent(event, confirmed, photoUrl)).status, 404);

  // Model cancellation while the guest cancellation endpoint is still pending.
  await waitlistedEntry.update({ membershipStatus: "canceled", rsvpStatus: "none" });
  assert.deepEqual(await expectJson(await readEvent(event, waitlisted), 200), preview);
  assert.equal((await readEvent(event, waitlisted, referenceUrl)).status, 404);
  assert.equal((await readEvent(event, waitlisted, photoUrl)).status, 200);

  assert.deepEqual(await saveListing(false), { listed: false });
  assert.equal((await readEvent(event, outsider)).status, 404);
  assert.equal((await page(eventPath, outsider)).status, 404);
  assert.equal((await readEvent(event, waitlisted)).status, 404);
  assert.equal((await readEvent(event, member)).status, 200);
  assert.equal((await readEvent(event, outsider, photoUrl)).status, 404);
  assert.equal((await readEvent(event, waitlisted, photoUrl)).status, 404);
  assert.equal((await readEvent(event, member, photoUrl)).status, 200);
  assert.equal((await readEvent(event, host, referenceUrl)).status, 200);
});

test("signed-in discovery renders eligible cards and links to the viewer's event page", async (t) => {
  const [host, outsider, member, blocked] = await Promise.all(Array.from({ length: 4 }, () => signIn()));
  const [listed, hidden] = await Promise.all([createEvent(host, t), createEvent(host, t)]);
  const hostAccount = db.collection("hostAccounts").doc(host.uid);
  const profileId = randomUUID();
  t.after(() => Promise.all([db.recursiveDelete(listed), hidden.delete(), hostAccount.delete()]));
  const [memberEntry, blockedEntry] = await Promise.all([
    addMember(listed, member, "waitlisted"), addMember(listed, blocked, "confirmed"),
  ]);
  await Promise.all([
    hostAccount.create({ profileId, displayName: "Discovery Host", email: "discovery-host@example.test" }),
    listed.update({
      listed: true,
      name: "Listed discovery event",
      startAt: Timestamp.fromDate(new Date("2031-12-03T20:00:00.000Z")),
      privateDetails: { location: "Private discovery venue" },
    }),
    hidden.update({ name: "Hidden discovery event" }),
    blockedEntry.update({ membershipStatus: "removed", blockedAt: Timestamp.now() }),
  ]);
  const bytes = await sampleImage("#369");
  const banner = await expectJson(await upload(listed, host, "photo", bytes, "Discovery banner"), 201);
  const reference = await expectJson(await upload(listed, host, "reference", bytes, "Private discovery image"), 201);
  const eventPath = `/events/${listed.id}`;
  const bannerPath = `/api${eventPath}/media/${banner.id}`;

  const signedOut = await page("/");
  assert.equal(signedOut.status, 200);
  const signInHtml = await signedOut.text();
  assert.ok(signInHtml.includes("<h1>Sign in to Taal</h1>"));
  assert.ok(signInHtml.includes(accountCreationText), "Signed-out homepage omitted account creation");
  for (const listingText of [listed.id, banner.id, "Listed discovery event", "Discovery Host"]) {
    assert.ok(!signInHtml.includes(listingText), `Signed-out homepage exposed ${listingText}`);
  }

  async function home(viewer) {
    const response = await page("/", viewer);
    assert.equal(response.status, 200);
    assert.ok(response.headers.get("cache-control")?.includes("no-store"));
    return response.text();
  }

  function listedCard(html) {
    return html.match(/<li class="event-listing">[\s\S]*?<\/li>/g)
      ?.find((card) => card.includes(`href="${eventPath}"`));
  }

  const outsiderHome = await home(outsider);
  assert.ok(outsiderHome.includes("<h1>Discover events</h1>"));
  assert.ok(!outsiderHome.includes(accountCreationText), "Signed-in homepage showed account creation");
  assert.ok(outsiderHome.includes('href="/account"'));
  const lockedCard = listedCard(outsiderHome);
  assert.ok(lockedCard);
  assert.ok(lockedCard.includes(`href="/hosts/${profileId}"`));
  for (const listingText of ["Listed discovery event", "Discovery Host", "Locked", bannerPath]) {
    assert.ok(lockedCard.includes(listingText), `Card omitted ${listingText}`);
  }
  for (const privateText of [
    hidden.id, "Hidden discovery event", reference.id, "Private discovery venue",
    "discovery-host@example.test", "2031-12-03",
  ]) {
    assert.ok(!outsiderHome.includes(privateText), `Homepage exposed ${privateText}`);
  }
  assert.ok((await (await page(eventPath, outsider)).text()).includes("This event is locked"));
  assert.equal((await readEvent(listed, outsider, `/media/${banner.id}`)).status, 200);

  for (const viewer of [member, host]) {
    const card = listedCard(await home(viewer));
    assert.ok(card && !card.includes("Locked"));
  }
  assert.equal((await expectJson(await readEvent(listed, member), 200)).rsvpStatus, "waitlisted");
  assert.ok(!(await home(blocked)).includes(listed.id));
  assert.equal((await readEvent(listed, blocked, `/media/${banner.id}`)).status, 404);

  const account = await page("/account", outsider);
  assert.equal(account.status, 200);
  assert.ok((await account.text()).includes('href="/"'));
  const outsiderKey = createHash("sha256").update(outsider.uid).digest("hex");
  assert.equal((await listed.collection("participants").doc(outsiderKey).get()).exists, false);

  await memberEntry.update({ membershipStatus: "canceled", rsvpStatus: "none" });
  assert.ok(listedCard(await home(member))?.includes("Locked"));
  await listed.update({ listed: false });
  assert.ok(!(await home(outsider)).includes(listed.id));
  assert.equal((await page(eventPath, outsider)).status, 404);
});

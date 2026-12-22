import assert from "node:assert/strict";
import { randomUUID } from "node:crypto";
import { existsSync } from "node:fs";
import { registerHooks } from "node:module";
import process from "node:process";
import test from "node:test";
import { fileURLToPath, pathToFileURL, URL } from "node:url";

// event-access.ts uses the app's `@/` alias and extensionless imports, which plain Node can't resolve.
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

const { getFirestore, Timestamp } = await import("firebase-admin/firestore");
const { readConfirmedGuestEvent, readEventView } = await import("../../src/lib/events/event-access.ts");
const { privateDetailKeys } = await import("../../src/lib/events/event-details-input.ts");
const { eventAccountKey } = await import("../../src/lib/events/event-participant.ts");
const { GuestSongRequests } = await import("../../src/lib/events/guest-song-requests.ts");
const { getFirebaseAdminApp } = await import("../../src/lib/firebase/admin.ts");
const { SpotifyAppTokens } = await import("../../src/lib/spotify/app-token.ts");

const db = getFirestore(getFirebaseAdminApp());
const credentials = { clientId: "test-client", clientSecret: "test-secret" };
const trackId = "4uLU6hMCjMI75M1A2tKUQC";
const startAt = "2031-05-06T19:30:00.000Z";

async function createEvent(t, fields = {}) {
  const event = db.collection("events").doc(`test-${randomUUID()}`);
  t.after(() => db.recursiveDelete(event));
  await event.create({
    ownerUid: `host-${randomUUID()}`, name: "Service details event", startAt: Timestamp.fromDate(new Date(startAt)),
    listed: false, capacity: 40, songRequestsClosedAt: null, ...fields,
  });
  return event;
}

async function addGuest(event, uid, fields = {}) {
  const ref = event.collection("participants").doc(eventAccountKey(uid));
  await ref.create({
    uid, membershipStatus: "active", blockedAt: null, rsvpStatus: "confirmed", waitlistPosition: null,
    joinedAt: Timestamp.now(), ...fields,
  });
  return ref;
}

/** Spotify test double: the token endpoint and a track lookup that always finds the track. */
function songRequests() {
  const send = async (url) => {
    if (url.origin === "https://accounts.spotify.com") {
      return globalThis.Response.json({ access_token: "app-token", token_type: "Bearer", expires_in: 3600 });
    }
    const id = url.pathname.split("/").at(-1);
    return globalThis.Response.json({
      type: "track", id, name: "Sample Song", artists: [{ name: "Sample Artist" }],
      album: { name: "Album", images: [] }, duration_ms: 200_000,
    });
  };
  return new GuestSongRequests(credentials, db, new SpotifyAppTokens(send), send);
}

const allowedDetailKeys = new Set(["startAt", "referenceImages", ...privateDetailKeys]);

test("a new request is created and the follow-up read returns only the confirmed guest's details", async (t) => {
  const event = await createEvent(t, {
    privateDetails: { location: "Sample Hall", dressCode: "All white", contact: "Text the host line", unknownKey: "hidden" },
    hostNotes: "host only",
  });
  const uid = `guest-${randomUUID()}`;
  await addGuest(event, uid);
  const now = Timestamp.now();
  const firstRef = randomUUID();
  const secondRef = randomUUID();
  await db.batch()
    .create(event.collection("media").doc("photo"), {
      id: randomUUID(), kind: "photo", alt: "Banner", objectPath: "private/photo.webp", createdAt: now,
    })
    .create(event.collection("media").doc(secondRef), {
      id: secondRef, kind: "reference", alt: "Second look", objectPath: "private/second.webp",
      createdAt: Timestamp.fromMillis(now.toMillis() + 1_000),
    })
    .create(event.collection("media").doc(firstRef), {
      id: firstRef, kind: "reference", alt: "First look", objectPath: "private/first.webp", createdAt: now,
    })
    .commit();

  const result = await songRequests().submit(event.id, { uid, sessionKey: `session-${uid}` }, { trackId, name: "Sam" });
  assert.equal(result.status, "created");
  const details = await readConfirmedGuestEvent(event.id, uid);

  assert.deepEqual(details, {
    name: "Service details event",
    details: {
      startAt, location: "Sample Hall", dressCode: "All white", contact: "Text the host line",
      referenceImages: [
        { id: firstRef, kind: "reference", alt: "First look" },
        { id: secondRef, kind: "reference", alt: "Second look" },
      ],
    },
  });
  for (const key of Object.keys(details.details)) assert.ok(allowedDetailKeys.has(key), key);
  assert.doesNotMatch(JSON.stringify(details), /objectPath|private\/|host only|hidden|ownerUid|capacity|Banner/);

  // The details match what the event page reads for the same guest.
  const view = await readEventView(event.id, uid);
  assert.deepEqual(details.details, view.details);
  assert.equal((await event.collection("songRequests").count().get()).data().count, 1);
});

test("unannounced details are left out rather than sent as placeholders", async (t) => {
  const event = await createEvent(t, {
    startAt: null, privateDetails: { location: "", description: 7, dressCode: null, contact: "Ask at the door" },
  });
  const uid = `guest-${randomUUID()}`;
  await addGuest(event, uid);
  assert.equal((await songRequests().submit(event.id, { uid, sessionKey: `session-${uid}` }, { trackId, name: "Sam" })).status, "created");
  assert.deepEqual(await readConfirmedGuestEvent(event.id, uid), {
    name: "Service details event", details: { startAt: null, contact: "Ask at the door" },
  });
});

test("losing confirmed access after the save stops the detail read but keeps the request", async (t) => {
  const changes = [
    ["canceled", (event, member) => member.update({ membershipStatus: "canceled", rsvpStatus: "none" })],
    ["removed", (event, member) => member.update({ membershipStatus: "removed" })],
    ["blocked", (event, member) => member.update({ blockedAt: Timestamp.now() })],
    ["waitlisted", (event, member) => member.update({ rsvpStatus: "waitlisted", waitlistPosition: 1 })],
    ["rsvp none", (event, member) => member.update({ rsvpStatus: "none" })],
    ["event deleted", (event) => event.delete()],
  ];
  for (const [label, change] of changes) {
    const event = await createEvent(t, { privateDetails: { location: "Hidden venue" } });
    const uid = `guest-${randomUUID()}`;
    const member = await addGuest(event, uid);
    assert.equal((await songRequests().submit(event.id, { uid, sessionKey: `session-${uid}` }, { trackId, name: "Sam" })).status, "created", label);
    const saved = event.collection("songRequests").doc(`${eventAccountKey(uid)}_${trackId}`);

    await change(event, member);
    assert.equal(await readConfirmedGuestEvent(event.id, uid), null, label);
    if (label !== "event deleted") assert.ok((await saved.get()).exists, label);
  }

  // The host is never a confirmed guest, so the helper returns nothing for the owner either.
  const event = await createEvent(t);
  assert.equal(await readConfirmedGuestEvent(event.id, (await event.get()).get("ownerUid")), null);
  assert.equal(await readConfirmedGuestEvent("Not An Id", "anyone"), null);
});

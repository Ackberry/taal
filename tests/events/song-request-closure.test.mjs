import assert from "node:assert/strict";
import { randomUUID } from "node:crypto";
import process from "node:process";
import test from "node:test";
import { getFirestore, Timestamp } from "firebase-admin/firestore";
import { eventAccountKey } from "../../src/lib/events/event-participant.ts";
import { GuestSongRequests } from "../../src/lib/events/guest-song-requests.ts";
import { HostSongRequests } from "../../src/lib/events/host-song-requests.ts";
import {
  HostSongRequestAvailability,
  parseSongRequestAvailability,
} from "../../src/lib/events/song-request-availability.ts";
import { parseSongRequestInput } from "../../src/lib/events/song-request-input.ts";
import { getFirebaseAdminApp } from "../../src/lib/firebase/admin.ts";
import { SpotifyAppTokens } from "../../src/lib/spotify/app-token.ts";
import { appOrigin, signIn } from "./emulator-session.mjs";

process.env.FIREBASE_AUTH_EMULATOR_HOST = "127.0.0.1:9099";
process.env.FIRESTORE_EMULATOR_HOST = "127.0.0.1:8080";
process.env.NEXT_PUBLIC_FIREBASE_PROJECT_ID = "demo-taal";

const db = getFirestore(getFirebaseAdminApp());
const credentials = { clientId: "test-client", clientSecret: "test-secret" };
const trackId = "4uLU6hMCjMI75M1A2tKUQC";
const otherTrackId = "7ouMYWpwJ422jRcDASZB7P";
const open = { open: true, closedAt: null, closedBy: null, closesAt: null };

async function createEvent(t, ownerUid = `host-${randomUUID()}`, fields = {}) {
  const event = db.collection("events").doc(`test-${randomUUID()}`);
  t.after(() => db.recursiveDelete(event));
  await event.create({ ownerUid, name: "Song request closure event", startAt: null, listed: false, ...fields });
  return { event, ownerUid };
}

async function addMember(event, uid, details = {}) {
  await event.collection("participants").doc(eventAccountKey(uid)).create({
    uid,
    membershipStatus: "active",
    blockedAt: null,
    rsvpStatus: "confirmed",
    waitlistPosition: null,
    joinedAt: Timestamp.now(),
    ...details,
  });
}

const requestCount = async (event) => (await event.collection("songRequests").count().get()).data().count;
const closedAt = async (event) => (await event.get()).get("songRequestsClosedAt") ?? null;
const auditActions = async (event) => (await event.collection("auditEntries").orderBy("createdAt").get())
  .docs.map((doc) => doc.get("action"));

function catalogTrack(id) {
  return {
    type: "track", id, name: `Song ${id.slice(0, 4)}`, artists: [{ name: "Artist" }],
    album: { name: "Album", images: [] }, duration_ms: 200_000,
  };
}

/** Fake Spotify that records track lookups. */
function spotify() {
  const lookups = [];
  const send = async (url) => {
    if (url.origin === "https://accounts.spotify.com") {
      return globalThis.Response.json({ access_token: "app-token", token_type: "Bearer", expires_in: 3600 });
    }
    const id = url.pathname.split("/").at(-1);
    lookups.push(id);
    return globalThis.Response.json(catalogTrack(id));
  };
  return { lookups, requests: new GuestSongRequests(credentials, db, new SpotifyAppTokens(send), send) };
}

function input(body) {
  const parsed = parseSongRequestInput(body);
  assert.ok(parsed && !("fields" in parsed), JSON.stringify(body));
  return parsed;
}

test("the availability body accepts only a boolean open field", () => {
  assert.deepEqual(parseSongRequestAvailability({ open: false }), { open: false });
  assert.deepEqual(parseSongRequestAvailability({ open: true }), { open: true });
  for (const body of [null, undefined, "open", [], {}, { open: "false" }, { open: 0 }, { open: null },
    { open: true, closedAt: null }, { closed: true }]) {
    assert.equal(parseSongRequestAvailability(body), null, JSON.stringify(body));
  }
});

test("requests start open, and only the owner can close and reopen them", async (t) => {
  const { event, ownerUid } = await createEvent(t);
  const guest = `guest-${randomUUID()}`;
  await addMember(event, guest);
  const hosts = new HostSongRequests(db);
  const availability = new HostSongRequestAvailability(db);

  assert.deepEqual((await hosts.list(event.id, ownerUid)).availability, open);

  for (const uid of [guest, `host-${randomUUID()}`]) {
    assert.equal(await availability.update(event.id, uid, { open: false }), null);
  }
  for (const eventId of ["Bad_ID", "../events", `test-${randomUUID()}`]) {
    assert.equal(await availability.update(eventId, ownerUid, { open: false }), null, eventId);
  }
  assert.equal(await closedAt(event), null);
  assert.deepEqual(await auditActions(event), []);

  const closed = await availability.update(event.id, ownerUid, { open: false });
  assert.equal(closed.open, false);
  const saved = await closedAt(event);
  assert.ok(saved instanceof Timestamp);
  assert.equal(closed.closedAt, saved.toDate().toISOString());
  assert.deepEqual((await hosts.list(event.id, ownerUid)).availability, closed);

  // Closing again keeps the first close time and adds no audit entry.
  assert.deepEqual(await availability.update(event.id, ownerUid, { open: false }), closed);
  assert.equal((await closedAt(event)).toMillis(), saved.toMillis());

  // Another account still cannot reopen.
  assert.equal(await availability.update(event.id, guest, { open: true }), null);
  assert.ok(await closedAt(event));

  assert.deepEqual(await availability.update(event.id, ownerUid, { open: true }), open);
  assert.equal(await closedAt(event), null);
  assert.deepEqual(await availability.update(event.id, ownerUid, { open: true }), open);
  assert.deepEqual(await auditActions(event), ["event_song_requests_closed", "event_song_requests_reopened"]);
  const entry = (await event.collection("auditEntries").limit(1).get()).docs[0].data();
  assert.deepEqual(Object.keys(entry).sort(), ["action", "actorUid", "createdAt"]);
  assert.equal(entry.actorUid, ownerUid);
});

test("a submission after closure fails without a lookup or a stored request, and reopening restores it", async (t) => {
  const { event, ownerUid } = await createEvent(t);
  const guest = `guest-${randomUUID()}`;
  await addMember(event, guest);
  const { lookups, requests } = spotify();
  const browser = { uid: guest, sessionKey: `session-${guest}` };
  const availability = new HostSongRequestAvailability(db);
  const hosts = new HostSongRequests(db);

  const first = await requests.submit(event.id, browser, input({ trackId, name: "Sam" }));
  assert.equal(first.status, "created");
  await availability.update(event.id, ownerUid, { open: false });

  assert.deepEqual(await requests.submit(event.id, browser, input({ trackId: otherTrackId, name: "Sam" })),
    { status: "song_requests_closed" });
  assert.deepEqual(lookups, [trackId]);
  assert.equal(await requestCount(event), 1);

  // Existing requests stay available to the owner while closed.
  const list = await hosts.list(event.id, ownerUid);
  assert.equal(list.availability.open, false);
  assert.deepEqual(list.requests.map(({ name, track }) => [name, track.id]), [["Sam", trackId]]);

  await availability.update(event.id, ownerUid, { open: true });
  assert.equal((await requests.submit(event.id, browser, input({ trackId: otherTrackId, name: "Sam" }))).status,
    "created");
  assert.equal(await requestCount(event), 2);
});

function put(eventId, account, body, { origin = appOrigin, contentType = "application/json" } = {}) {
  return fetch(`${appOrigin}/api/host/events/${encodeURIComponent(eventId)}/song-requests/availability`, {
    method: "PUT",
    headers: { origin, "content-type": contentType, ...(account && { cookie: account.cookie }) },
    body: typeof body === "string" ? body : JSON.stringify(body),
  });
}

async function expectJson(response, status, code) {
  const text = await response.text();
  assert.equal(response.status, status, text);
  assert.equal(response.headers.get("cache-control"), "private, no-store");
  const body = JSON.parse(text);
  if (code) assert.equal(body.code, code, text);
  return body;
}

test("the availability route lets only the signed-in owner close and reopen requests", async (t) => {
  const [host, otherHost, guest] = await Promise.all([signIn(), signIn(), signIn()]);
  const { event } = await createEvent(t, host.uid);
  await createEvent(t, otherHost.uid);
  await addMember(event, guest.uid);

  await expectJson(await put(event.id, host, { open: false }, { origin: "https://attacker.example" }), 403,
    "invalid_origin");
  await expectJson(await put(event.id, null, { open: false }), 401, "sign_in_required");
  await expectJson(await put(event.id, host, "open=false", { contentType: "text/plain" }), 415, "invalid_content_type");
  for (const body of ["{", { open: "false" }, { open: false, closedAt: null }, {}]) {
    await expectJson(await put(event.id, host, body), 400, "invalid_input");
  }
  for (const account of [otherHost, guest]) {
    await expectJson(await put(event.id, account, { open: false }), 404, "event_unavailable");
  }
  await expectJson(await put("Bad_ID", host, { open: false }), 404, "event_unavailable");
  await expectJson(await put(`test-${randomUUID()}`, host, { open: false }), 404, "event_unavailable");
  assert.equal(await closedAt(event), null, "refused requests leave requests open");

  const closed = await expectJson(await put(event.id, host, { open: false }), 200);
  assert.deepEqual(Object.keys(closed).sort(), ["closedAt", "closedBy", "closesAt", "open"]);
  assert.equal(closed.open, false);
  assert.equal(closed.closedAt, (await closedAt(event)).toDate().toISOString());

  // The owner's list reports the saved state.
  const list = await fetch(`${appOrigin}/api/host/events/${event.id}/song-requests`, { headers: { cookie: host.cookie } });
  assert.deepEqual((await expectJson(list, 200)).availability, closed);

  await expectJson(await put(event.id, guest, { open: true }), 404, "event_unavailable");
  assert.ok(await closedAt(event));

  assert.deepEqual(await expectJson(await put(event.id, host, { open: true }), 200), open);
  assert.equal(await closedAt(event), null);
});

function postRequest(eventId, account, body) {
  return fetch(`${appOrigin}/api/events/${encodeURIComponent(eventId)}/song-requests`, {
    method: "POST",
    headers: { origin: appOrigin, "content-type": "application/json", cookie: account.cookie },
    body: JSON.stringify(body),
  });
}

test("a direct request after closure is refused, and the guest page shows the saved state", async (t) => {
  const [host, guest] = await Promise.all([signIn(), signIn()]);
  const { event } = await createEvent(t, host.uid);
  await addMember(event, guest.uid);
  const page = async () => {
    const response = await fetch(`${appOrigin}/events/${event.id}`, { headers: { cookie: guest.cookie } });
    assert.equal(response.status, 200);
    return response.text();
  };

  const opened = await page();
  assert.ok(opened.includes('id="event-track-search"'));
  assert.equal(opened.includes("Song requests are closed."), false);

  await expectJson(await put(event.id, host, { open: false }), 200);
  const refused = await postRequest(event.id, guest, { trackId, name: "Sam" });
  assert.equal(refused.status, 409);
  assert.equal((await refused.json()).code, "song_requests_closed");
  assert.equal(await requestCount(event), 0);

  const closedPage = await page();
  assert.ok(closedPage.includes("Song requests are closed."));
  assert.equal(closedPage.includes('id="event-track-search"'), false);

  await expectJson(await put(event.id, host, { open: true }), 200);
  const reopened = await page();
  assert.ok(reopened.includes('id="event-track-search"'));
  assert.equal(reopened.includes("Song requests are closed."), false);
});

test("the owner page shows the state and existing requests while closed", async (t) => {
  const [host, guest] = await Promise.all([signIn(), signIn()]);
  const { event } = await createEvent(t, host.uid, { songRequestsClosedAt: Timestamp.now() });
  await addMember(event, guest.uid);
  const track = { id: trackId, name: "Closure song", artists: ["Artist"], album: null, imageUrl: null,
    durationMs: null, url: `https://open.spotify.com/track/${trackId}` };
  await event.collection("songRequests").doc(`${eventAccountKey(guest.uid)}_${trackId}`).create({
    uid: guest.uid, participantId: eventAccountKey(guest.uid), trackId, track, name: "Sam", createdAt: Timestamp.now(),
  });
  const ownerPage = (account) => fetch(`${appOrigin}/host/events/${event.id}/song-requests`, {
    headers: { cookie: account.cookie },
    redirect: "manual",
  });

  const response = await ownerPage(host);
  assert.equal(response.status, 200);
  const html = await response.text();
  assert.ok(html.includes("Reopen song requests"));
  assert.ok(html.includes("Closure song"));
  assert.ok(html.includes("Requested by <!-- -->Sam") || html.includes("Requested by Sam"));

  const refused = await ownerPage(guest);
  assert.equal(refused.status, 404);
  assert.equal((await refused.text()).includes("Closure song"), false);
});

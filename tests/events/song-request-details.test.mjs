import assert from "node:assert/strict";
import { createHash, randomUUID } from "node:crypto";
import process from "node:process";
import test from "node:test";
import { initializeApp } from "firebase-admin/app";
import { getFirestore, Timestamp } from "firebase-admin/firestore";
import { appOrigin, signIn } from "./emulator-session.mjs";

process.env.FIRESTORE_EMULATOR_HOST = "127.0.0.1:8080";
const db = getFirestore(initializeApp({ projectId: "demo-taal" }));
const trackId = "4uLU6hMCjMI75M1A2tKUQC";
const otherTrackId = "7ouMYWpwJ422jRcDASZB7P";
const startAt = "2031-05-06T19:30:00.000Z";
const track = {
  id: trackId, name: "Sample Song", artists: ["Sample Artist"], album: null, imageUrl: null, durationMs: null,
  url: `https://open.spotify.com/track/${trackId}`,
};
const accountKey = (uid) => createHash("sha256").update(uid).digest("hex");

async function createEvent(t, ownerUid, fields = {}, privateDetails = {}) {
  const event = db.collection("events").doc(`test-${randomUUID()}`);
  t.after(() => db.recursiveDelete(event));
  await event.create({
    ownerUid, name: "Details after request", startAt: Timestamp.fromDate(new Date(startAt)), listed: false,
    capacity: 40, privateDetails: { dressCode: "All white", contact: "Text the host line", ...privateDetails },
    ...fields,
  });
  return event;
}

async function addGuest(event, account, fields = {}) {
  const ref = event.collection("participants").doc(accountKey(account.uid));
  await ref.create({
    uid: account.uid, membershipStatus: "active", blockedAt: null, rsvpStatus: "confirmed",
    waitlistPosition: null, joinedAt: Timestamp.now(), ...fields,
  });
  return ref;
}

/** Seeds a saved request so the route answers it without contacting Spotify. */
async function saveRequest(event, account, name = "Sam") {
  const createdAt = Timestamp.fromDate(new Date("2031-01-02T03:04:05.000Z"));
  await event.collection("songRequests").doc(`${accountKey(account.uid)}_${trackId}`).create({
    uid: account.uid, participantId: accountKey(account.uid), trackId, track, name, createdAt,
  });
  return { track, name, createdAt: createdAt.toDate().toISOString() };
}

async function request(event, account, body = { trackId, name: "Sam" }) {
  const response = await fetch(`${appOrigin}/api/events/${event.id}/song-requests`, {
    method: "POST",
    headers: { origin: appOrigin, "content-type": "application/json", ...(account && { cookie: account.cookie }) },
    body: JSON.stringify(body),
  });
  assert.equal(response.headers.get("cache-control"), "no-store");
  return { status: response.status, body: await response.json() };
}

function assertNoSuccess({ body }, code) {
  assert.equal(body.code, code, JSON.stringify(body));
  assert.equal("request" in body, false);
  assert.equal("event" in body, false);
  assert.doesNotMatch(JSON.stringify(body), /All white|Text the host line|Hidden venue|startAt/);
}

test("a saved request returns only the event details the confirmed guest may see", async (t) => {
  const [host, guest] = await Promise.all([signIn(), signIn()]);
  const event = await createEvent(t, host.uid, { songRequestsClosedAt: null });
  await addGuest(event, guest);
  const saved = await saveRequest(event, guest);

  const first = await request(event, guest);
  assert.equal(first.status, 200);
  assert.deepEqual(first.body, {
    request: saved,
    // The venue is not announced yet, so it is omitted and the page shows TBA.
    event: { name: "Details after request", details: { startAt, dressCode: "All white", contact: "Text the host line" } },
  });
  assert.doesNotMatch(JSON.stringify(first.body), new RegExp(`${host.uid}|capacity|ownerUid|songRequestsClosedAt`));

  // Each response is a fresh server read, not details the browser held earlier.
  await event.update({ "privateDetails.location": "Sample Hall, 1 Example Street", "privateDetails.dressCode": null });
  const updated = await request(event, guest);
  assert.deepEqual(updated.body.event.details, {
    startAt, location: "Sample Hall, 1 Example Street", contact: "Text the host line",
  });

  // A repeat after requests close still confirms the earlier request with current details.
  await event.update({ songRequestsClosedAt: Timestamp.now() });
  const repeated = await request(event, guest);
  assert.equal(repeated.status, 200);
  assert.equal(repeated.body.event.details.location, "Sample Hall, 1 Example Street");
});

test("failed requests carry no request or event details", async (t) => {
  const [host, guest, waitlisted, outsider] = await Promise.all([signIn(), signIn(), signIn(), signIn()]);
  const event = await createEvent(t, host.uid, {}, { location: "Hidden venue" });
  await addGuest(event, guest);
  await addGuest(event, waitlisted, { rsvpStatus: "waitlisted", waitlistPosition: 1 });

  const invalid = await request(event, guest, { trackId, name: "" });
  assert.equal(invalid.status, 400);
  assertNoSuccess(invalid, "invalid_input");
  const waiting = await request(event, waitlisted);
  assert.equal(waiting.status, 403);
  assertNoSuccess(waiting, "confirmed_rsvp_required");
  const hostAttempt = await request(event, host);
  assert.equal(hostAttempt.status, 403);
  assertNoSuccess(hostAttempt, "confirmed_rsvp_required");
  const stranger = await request(event, outsider);
  assert.equal(stranger.status, 404);
  assertNoSuccess(stranger, "event_unavailable");

  // Next.js runs with placeholder Spotify credentials, so a new track fails at the lookup.
  const spotify = await request(event, guest, { trackId: otherTrackId, name: "Sam" });
  assert.equal(spotify.status, 503);
  assertNoSuccess(spotify, "spotify_unavailable");

  await event.update({ songRequestsClosedAt: Timestamp.now() });
  const closed = await request(event, guest, { trackId: otherTrackId, name: "Sam" });
  assert.equal(closed.status, 409);
  assertNoSuccess(closed, "song_requests_closed");
  assert.equal((await event.collection("songRequests").count().get()).data().count, 0);
});

test("losing confirmed access stops a fresh private detail read", async (t) => {
  const host = await signIn();
  const event = await createEvent(t, host.uid, {}, { location: "Hidden venue" });
  const changes = [
    [{ membershipStatus: "canceled", rsvpStatus: "none" }, 404, "event_unavailable"],
    [{ membershipStatus: "removed" }, 404, "event_unavailable"],
    [{ blockedAt: Timestamp.now() }, 404, "event_unavailable"],
    [{ rsvpStatus: "waitlisted", waitlistPosition: 1 }, 403, "confirmed_rsvp_required"],
  ];
  for (const [change, status, code] of changes) {
    const guest = await signIn();
    const member = await addGuest(event, guest);
    await saveRequest(event, guest);
    const before = await request(event, guest);
    assert.equal(before.body.event.details.location, "Hidden venue");

    await member.update(change);
    const after = await request(event, guest);
    assert.equal(after.status, status, JSON.stringify(change));
    assertNoSuccess(after, code);
  }
});

test("the event page still shows TBA for an unannounced venue", async (t) => {
  const [host, guest] = await Promise.all([signIn(), signIn()]);
  const event = await createEvent(t, host.uid);
  await addGuest(event, guest);
  const page = await fetch(`${appOrigin}/events/${event.id}`, { headers: { cookie: guest.cookie } });
  assert.equal(page.status, 200);
  const html = await page.text();
  assert.match(html, /<dt>Venue or address<\/dt><dd>TBA<\/dd>/);
  assert.match(html, /<dt>Theme or dress code<\/dt><dd>All white<\/dd>/);
});

test("a rate-limited repeat carries no request or event details", async (t) => {
  const [host, guest] = await Promise.all([signIn(), signIn()]);
  const event = await createEvent(t, host.uid, {}, { location: "Hidden venue" });
  await addGuest(event, guest);
  await saveRequest(event, guest);
  await event.collection("trackSearchAttempts").doc(accountKey(guest.uid)).set({
    count: 10_000, resetsAt: Timestamp.fromMillis(Date.now() + 60 * 60 * 1_000),
  });

  const limited = await request(event, guest);
  assert.equal(limited.status, 429);
  assertNoSuccess(limited, "rate_limited");
});

test("a failed detail read still confirms the saved request with no event", async (t) => {
  const [host, guest] = await Promise.all([signIn(), signIn()]);
  const event = await createEvent(t, host.uid, {}, { location: "Hidden venue" });
  await addGuest(event, guest);
  const saved = await saveRequest(event, guest);
  // Malformed reference images make the event read throw after the request is answered.
  for (const alt of ["First", "Second"]) {
    const id = randomUUID();
    await event.collection("media").doc(id).create({ id, kind: "reference", alt, objectPath: "x", createdAt: "not a time" });
  }

  const response = await request(event, guest);
  assert.equal(response.status, 200);
  assert.deepEqual(response.body, { request: saved, event: null });
  assert.equal((await event.collection("songRequests").count().get()).data().count, 1);
});

test("the event page shows TBA for an unannounced start time and venue and omits other blank fields", async (t) => {
  const [host, guest] = await Promise.all([signIn(), signIn()]);
  const event = await createEvent(t, host.uid, { startAt: null });
  await event.update({ privateDetails: { contact: "Text the host line" } });
  await addGuest(event, guest);
  const html = await (await fetch(`${appOrigin}/events/${event.id}`, { headers: { cookie: guest.cookie } })).text();
  assert.match(html, /<dt>Start time<\/dt><dd>TBA<\/dd>/);
  assert.match(html, /<dt>Venue or address<\/dt><dd>TBA<\/dd>/);
  assert.match(html, /<dt>Event or accessibility contact<\/dt><dd>Text the host line<\/dd>/);
  assert.doesNotMatch(html, /<dt>(Theme or dress code|Description|Directions)<\/dt>/);
});

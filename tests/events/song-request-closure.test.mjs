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
import { songRequestBurstKey } from "../../src/lib/events/song-request-burst.ts";
import { parseSongRequestInput } from "../../src/lib/events/song-request-input.ts";
import { songRequestsOpen } from "../../src/lib/events/song-request-record.ts";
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
const open = { open: true, closedAt: null };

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
    assert.equal(await availability.update(event.id, uid, false), null);
  }
  for (const eventId of ["Bad_ID", "../events", `test-${randomUUID()}`]) {
    assert.equal(await availability.update(eventId, ownerUid, false), null, eventId);
  }
  assert.equal(await closedAt(event), null);
  assert.deepEqual(await auditActions(event), []);

  const closed = await availability.update(event.id, ownerUid, false);
  assert.equal(closed.open, false);
  const saved = await closedAt(event);
  assert.ok(saved instanceof Timestamp);
  assert.equal(closed.closedAt, saved.toDate().toISOString());
  assert.deepEqual((await hosts.list(event.id, ownerUid)).availability, closed);

  // Closing again keeps the first close time and adds no audit entry.
  assert.deepEqual(await availability.update(event.id, ownerUid, false), closed);
  assert.equal((await closedAt(event)).toMillis(), saved.toMillis());

  // Another account still cannot reopen.
  assert.equal(await availability.update(event.id, guest, true), null);
  assert.ok(await closedAt(event));

  assert.deepEqual(await availability.update(event.id, ownerUid, true), open);
  assert.equal(await closedAt(event), null);
  assert.deepEqual(await availability.update(event.id, ownerUid, true), open);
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
  await availability.update(event.id, ownerUid, false);

  assert.deepEqual(await requests.submit(event.id, browser, input({ trackId: otherTrackId, name: "Sam" })),
    { status: "song_requests_closed" });
  assert.deepEqual(lookups, [trackId]);
  assert.equal(await requestCount(event), 1);

  // Existing requests stay available to the owner while closed.
  const list = await hosts.list(event.id, ownerUid);
  assert.equal(list.availability.open, false);
  assert.deepEqual(list.requests.map(({ name, track }) => [name, track.id]), [["Sam", trackId]]);

  await availability.update(event.id, ownerUid, true);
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
  assert.deepEqual(Object.keys(closed).sort(), ["closedAt", "open"]);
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

/** Fake Spotify whose track lookup runs `during` while the request is between its two transactions. */
function spotifyDuring(during) {
  const send = async (url) => {
    if (url.origin === "https://accounts.spotify.com") {
      return globalThis.Response.json({ access_token: "app-token", token_type: "Bearer", expires_in: 3600 });
    }
    await during?.();
    return globalThis.Response.json(catalogTrack(url.pathname.split("/").at(-1)));
  };
  return new GuestSongRequests(credentials, db, new SpotifyAppTokens(send), send);
}

const lookupCount = async (event, uid) =>
  (await event.collection("trackSearchAttempts").doc(eventAccountKey(uid)).get()).get("count") ?? 0;
const burstCount = async (event, sessionKey) =>
  (await event.collection("songRequestBursts").doc(songRequestBurstKey(sessionKey)).get()).get("count") ?? 0;

test("a closed submission stores nothing and leaves the burst window unchanged", async (t) => {
  const { event, ownerUid } = await createEvent(t);
  const guest = `guest-${randomUUID()}`;
  await addMember(event, guest);
  const browser = { uid: guest, sessionKey: `session-${randomUUID()}` };
  const { requests } = spotify();
  assert.equal((await requests.submit(event.id, browser, input({ trackId, name: "Sam" }))).status, "created");
  await new HostSongRequestAvailability(db).update(event.id, ownerUid, false);

  const before = { burst: await burstCount(event, browser.sessionKey) };
  assert.equal(before.burst, 1);
  for (const id of [otherTrackId, "1111111111111111111111"]) {
    assert.deepEqual(await requests.submit(event.id, browser, input({ trackId: id, name: "Sam" })),
      { status: "song_requests_closed" });
  }
  assert.equal(await requestCount(event), 1);
  assert.equal(await burstCount(event, browser.sessionKey), before.burst);

  // The guest's earlier request is still answered while closed, without a new request.
  assert.equal((await requests.submit(event.id, browser, input({ trackId, name: "Sam" }))).status, "existing");
  assert.equal(await requestCount(event), 1);
});

test("reopening restores submissions for confirmed guests only", async (t) => {
  const { event, ownerUid } = await createEvent(t, undefined, { songRequestsClosedAt: Timestamp.now() });
  const states = {
    confirmed: {},
    waitlisted: { rsvpStatus: "waitlisted", waitlistPosition: 1 },
    none: { rsvpStatus: "none" },
    canceled: { membershipStatus: "canceled", rsvpStatus: "none" },
    removed: { membershipStatus: "removed" },
    blocked: { blockedAt: Timestamp.now() },
  };
  const uids = {};
  for (const [label, fields] of Object.entries(states)) {
    uids[label] = `guest-${randomUUID()}`;
    await addMember(event, uids[label], fields);
  }
  uids.outsider = `guest-${randomUUID()}`;
  uids.owner = ownerUid;
  const { requests } = spotify();
  const submit = (uid) => requests.submit(event.id, { uid, sessionKey: `session-${uid}` }, input({ trackId, name: "Sam" }));

  assert.equal((await submit(uids.confirmed)).status, "song_requests_closed");
  assert.equal((await new HostSongRequestAvailability(db).update(event.id, ownerUid, true)).open, true);

  const expected = {
    confirmed: "created", waitlisted: "confirmed_rsvp_required", none: "confirmed_rsvp_required",
    canceled: "event_unavailable", removed: "event_unavailable", blocked: "event_unavailable",
    outsider: "event_unavailable", owner: "confirmed_rsvp_required",
  };
  for (const [label, status] of Object.entries(expected)) {
    assert.equal((await submit(uids[label])).status, status, label);
  }
  assert.equal(await requestCount(event), 1);
});

test("a close that commits while a submission waits on Spotify stops that submission", async (t) => {
  const { event, ownerUid } = await createEvent(t);
  const guest = `guest-${randomUUID()}`;
  await addMember(event, guest);
  const availability = new HostSongRequestAvailability(db);
  const requests = spotifyDuring(() => availability.update(event.id, ownerUid, false));
  const browser = { uid: guest, sessionKey: `session-${randomUUID()}` };

  assert.deepEqual(await requests.submit(event.id, browser, input({ trackId, name: "Sam" })),
    { status: "song_requests_closed" });
  assert.equal(await requestCount(event), 0);
  assert.equal(await burstCount(event, browser.sessionKey), 0);
  assert.ok(await closedAt(event));
});

test("parallel closes and submissions end in a consistent state", async (t) => {
  for (let round = 0; round < 6; round += 1) {
    const { event, ownerUid } = await createEvent(t);
    const guests = [`guest-${randomUUID()}`, `guest-${randomUUID()}`, `guest-${randomUUID()}`];
    for (const uid of guests) await addMember(event, uid);
    const { requests } = spotify();
    const availability = new HostSongRequestAvailability(db);

    const [closed, ...results] = await Promise.all([
      availability.update(event.id, ownerUid, false),
      ...guests.map((uid) => requests.submit(event.id, { uid, sessionKey: `s-${uid}` }, input({ trackId, name: "Sam" }))),
    ]);
    assert.equal(closed.open, false);
    const stored = await event.collection("songRequests").get();
    const created = results.filter(({ status }) => status === "created");
    assert.equal(stored.size, created.length);
    for (const result of results) assert.ok(["created", "song_requests_closed"].includes(result.status), result.status);
    // Every stored request was committed before the close.
    const closeTime = (await closedAt(event)).toMillis();
    for (const doc of stored.docs) assert.ok(doc.get("createdAt").toMillis() <= closeTime + 1_000);

    // Once the close has committed, nothing new is accepted.
    const late = `guest-${randomUUID()}`;
    await addMember(event, late);
    assert.equal((await requests.submit(event.id, { uid: late, sessionKey: `s-${late}` },
      input({ trackId, name: "Sam" }))).status, "song_requests_closed");
    assert.equal(await requestCount(event), stored.size);
  }
});

test("parallel owner closes and reopens settle on one saved state with matching audit entries", async (t) => {
  const { event, ownerUid } = await createEvent(t);
  const availability = new HostSongRequestAvailability(db);
  const results = await Promise.all([false, false, false, true, false].map((wantOpen) =>
    availability.update(event.id, ownerUid, wantOpen)));
  for (const result of results) assert.ok(result);
  const saved = await closedAt(event);
  const actions = await auditActions(event);
  // Audit entries alternate, starting with a close, and end with the saved state.
  for (let index = 0; index < actions.length; index += 1) {
    assert.equal(actions[index], index % 2 === 0 ? "event_song_requests_closed" : "event_song_requests_reopened");
  }
  assert.equal(actions.at(-1) === "event_song_requests_closed", Boolean(saved));
});

test("the route is idempotent and guests see the saved state on the event API after a refresh", async (t) => {
  const [host, guest, waiting] = await Promise.all([signIn(), signIn(), signIn()]);
  const { event } = await createEvent(t, host.uid);
  await addMember(event, guest.uid);
  await addMember(event, waiting.uid, { rsvpStatus: "waitlisted", waitlistPosition: 1 });
  const eventApi = async (account) => {
    const response = await fetch(`${appOrigin}/api/events/${event.id}`, { headers: { cookie: account.cookie } });
    assert.equal(response.status, 200);
    return response.json();
  };

  assert.equal((await eventApi(guest)).songRequestsOpen, true);
  const first = await expectJson(await put(event.id, host, { open: false }), 200);
  const second = await expectJson(await put(event.id, host, { open: false }), 200);
  assert.deepEqual(second, first);
  assert.equal((await eventApi(guest)).songRequestsOpen, false);
  assert.equal("songRequestsOpen" in (await eventApi(waiting)), false);
  assert.equal("songRequestsClosedAt" in (await eventApi(guest)), false);

  assert.deepEqual(await expectJson(await put(event.id, host, { open: true }), 200), open);
  assert.deepEqual(await expectJson(await put(event.id, host, { open: true }), 200), open);
  assert.equal((await eventApi(guest)).songRequestsOpen, true);
  assert.deepEqual(await auditActions(event), ["event_song_requests_closed", "event_song_requests_reopened"]);

  // A waitlisted guest's page has neither the search nor the closed note, open or closed.
  const waitingPage = await (await fetch(`${appOrigin}/events/${event.id}`, { headers: { cookie: waiting.cookie } })).text();
  assert.equal(waitingPage.includes('id="event-track-search"'), false);
  assert.equal(waitingPage.includes("Song requests are closed."), false);
});

test("the route refuses other methods, bodies, and accounts without changing the state", async (t) => {
  const [host, otherHost, guest] = await Promise.all([signIn(), signIn(), signIn()]);
  const { event } = await createEvent(t, host.uid);
  const { event: otherEvent } = await createEvent(t, otherHost.uid);
  await addMember(event, guest.uid);

  await expectJson(await put(event.id, guest, { open: false }, { origin: "https://attacker.example" }), 403, "invalid_origin");
  await expectJson(await put(event.id, { cookie: "taal_session=invalid" }, { open: false }), 401, "sign_in_required");
  await expectJson(await put(event.id, host, { open: false }, { contentType: "application/x-www-form-urlencoded" }), 415,
    "invalid_content_type");
  for (const body of ["null", "[]", "[{\"open\":false}]", "\"open\"", "true", { open: 0 }, { open: null }, { Open: false }]) {
    await expectJson(await put(event.id, host, body), 400, "invalid_input");
  }
  await expectJson(await put(otherEvent.id, host, { open: false }), 404, "event_unavailable");
  for (const method of ["POST", "PATCH", "DELETE"]) {
    const response = await fetch(`${appOrigin}/api/host/events/${event.id}/song-requests/availability`, {
      method, headers: { origin: appOrigin, "content-type": "application/json", cookie: host.cookie },
      body: method === "DELETE" ? undefined : JSON.stringify({ open: false }),
    });
    assert.equal(response.status, 405, method);
  }
  assert.equal(await closedAt(event), null);
  assert.equal(await closedAt(otherEvent), null);
  assert.deepEqual(await auditActions(event), []);
});

test("one function decides whether requests are open", () => {
  assert.equal(songRequestsOpen({}), true);
  assert.equal(songRequestsOpen({ songRequestsClosedAt: null }), true);
  assert.equal(songRequestsOpen({ songRequestsClosedAt: Timestamp.now() }), false);
});

// The shared lookup check runs before the closed check, so a refused submission still spends one lookup from the
// guest's budget. That keeps repeated submissions while closed rate limited, even though Taal never contacts Spotify.
test("a closed submission spends one lookup from the guest's budget", async (t) => {
  const { event, ownerUid } = await createEvent(t);
  const guest = `guest-${randomUUID()}`;
  await addMember(event, guest);
  await new HostSongRequestAvailability(db).update(event.id, ownerUid, false);
  const { requests, lookups } = spotify();
  const before = await lookupCount(event, guest);
  assert.equal((await requests.submit(event.id, { uid: guest, sessionKey: "s" }, input({ trackId, name: "Sam" }))).status,
    "song_requests_closed");
  assert.equal(await lookupCount(event, guest), before + 1);
  assert.deepEqual(lookups, []);
});

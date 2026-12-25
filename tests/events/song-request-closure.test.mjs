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
  maxSongRequestCloseDelayMs,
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

test("the availability body accepts only a boolean open field or a UTC closing time", () => {
  assert.deepEqual(parseSongRequestAvailability({ open: false }), { open: false });
  assert.deepEqual(parseSongRequestAvailability({ closesAt: null }), { closesAt: null });
  assert.deepEqual(parseSongRequestAvailability({ closesAt: "2031-04-13T16:47:00.000Z" }),
    { closesAt: new Date("2031-04-13T16:47:00.000Z") });
  assert.deepEqual(parseSongRequestAvailability({ open: true }), { open: true });
  for (const body of [null, undefined, "open", [], {}, { open: "false" }, { open: 0 }, { open: null },
    { open: true, closedAt: null }, { closed: true }, { open: true, closesAt: null }, { closesAt: "" },
    { closesAt: "2031-04-13T16:47:00Z" }, { closesAt: "2031-04-13 16:47:00.000Z" }, { closesAt: "2031-02-30T16:47:00.000Z" },
    { closesAt: "2031-04-13T16:47:00.000+01:00" }, { closesAt: 1_900_000_000_000 }, { closesAt: false }]) {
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

  // The region that announces a close is on the page while requests are open. It stays empty on a page
  // that loads already closed, so the message there is plain text.
  const emptyCloseStatus = /<p class="invite-meta" role="status" tabindex="-1"><\/p>/i;
  const opened = await page();
  assert.ok(opened.includes('id="event-track-search"'));
  assert.equal(opened.includes("Song requests are closed."), false);
  assert.match(opened, emptyCloseStatus);

  await expectJson(await put(event.id, host, { open: false }), 200);
  const refused = await postRequest(event.id, guest, { trackId, name: "Sam" });
  assert.equal(refused.status, 409);
  assert.equal((await refused.json()).code, "song_requests_closed");
  assert.equal(await requestCount(event), 0);

  const closedPage = await page();
  assert.ok(closedPage.includes("Song requests are closed."));
  assert.equal(closedPage.includes('id="event-track-search"'), false);
  assert.match(closedPage, emptyCloseStatus);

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

const hourMs = 60 * 60 * 1_000;
const iso = (ms) => new Date(ms).toISOString();
const closeAt = async (event) => (await event.get()).get("songRequestsCloseAt") ?? null;

/** Moves the saved closing time to this instant. The server reads its clock later, so it is at or past it. */
async function deadlineNow(event) {
  const at = Date.now();
  await event.update({ songRequestsCloseAt: Timestamp.fromMillis(at) });
  return at;
}

test("requests close at the scheduled instant and not before", () => {
  const at = Date.parse("2031-04-13T16:47:00.000Z");
  const event = { songRequestsCloseAt: Timestamp.fromMillis(at) };
  assert.equal(songRequestsOpen(event, at - 1), true);
  assert.equal(songRequestsOpen(event, at), false);
  assert.equal(songRequestsOpen(event, at + 1), false);
  assert.equal(songRequestsOpen({ ...event, songRequestsClosedAt: Timestamp.fromMillis(at - hourMs) }, at - 1), false);
  assert.equal(songRequestsOpen({ songRequestsCloseAt: null }, at), true);
});

test("only the owner can schedule a future closing time within the allowed range", async (t) => {
  const { event, ownerUid } = await createEvent(t);
  const guest = `guest-${randomUUID()}`;
  await addMember(event, guest);
  const availability = new HostSongRequestAvailability(db);
  const later = new Date(Math.ceil((Date.now() + 2 * hourMs) / 1_000) * 1_000);

  assert.equal(await availability.update(event.id, guest, { closesAt: later }), null);
  for (const closesAt of [new Date(Date.now() - 1_000), new Date(Date.now() + maxSongRequestCloseDelayMs + hourMs)]) {
    assert.equal(await availability.update(event.id, ownerUid, { closesAt }), "invalid_closing_time");
  }
  assert.equal(await closeAt(event), null);
  assert.deepEqual(await auditActions(event), []);

  const scheduled = await availability.update(event.id, ownerUid, { closesAt: later });
  assert.deepEqual(scheduled, { ...open, closesAt: later.toISOString() });
  assert.equal((await closeAt(event)).toMillis(), later.getTime());
  assert.deepEqual((await new HostSongRequests(db).list(event.id, ownerUid)).availability, scheduled);
  // Saving the same time again records nothing new.
  assert.deepEqual(await availability.update(event.id, ownerUid, { closesAt: later }), scheduled);

  assert.deepEqual(await availability.update(event.id, ownerUid, { closesAt: null }), open);
  assert.equal(await closeAt(event), null);
  assert.deepEqual(await auditActions(event), ["event_song_requests_close_scheduled", "event_song_requests_close_cleared"]);
  const entry = (await event.collection("auditEntries").where("action", "==", "event_song_requests_close_scheduled").get())
    .docs[0].data();
  assert.deepEqual(Object.keys(entry).sort(), ["action", "actorUid", "closesAt", "createdAt"]);
  assert.equal(entry.closesAt.toMillis(), later.getTime());
});

test("a passed schedule refuses submissions in the write transaction without a lookup", async (t) => {
  const { event } = await createEvent(t);
  const guest = `guest-${randomUUID()}`;
  await addMember(event, guest);
  const { lookups, requests } = spotify();
  const browser = { uid: guest, sessionKey: `session-${guest}` };

  // Open before the deadline. Then the deadline becomes the current instant, which the submit
  // transaction reads at or after, so the check meets the deadline without waiting on a timer.
  await event.update({ songRequestsCloseAt: Timestamp.fromMillis(Date.now() + hourMs) });
  assert.equal((await requests.submit(event.id, browser, input({ trackId, name: "Sam" }))).status, "created");
  await deadlineNow(event);
  assert.deepEqual(await requests.submit(event.id, browser, input({ trackId: otherTrackId, name: "Sam" })),
    { status: "song_requests_closed" });
  assert.deepEqual(lookups, [trackId]);
  assert.equal(await requestCount(event), 1);
  // A request accepted before the close can still be repeated.
  assert.equal((await requests.submit(event.id, browser, input({ trackId, name: "Sam" }))).status, "existing");
});

test("reopening after a passed schedule clears it, and a manual close keeps a schedule still ahead", async (t) => {
  const { event, ownerUid } = await createEvent(t);
  const guest = `guest-${randomUUID()}`;
  await addMember(event, guest);
  const { requests } = spotify();
  const browser = { uid: guest, sessionKey: `session-${guest}` };
  const availability = new HostSongRequestAvailability(db);
  const hosts = new HostSongRequests(db);

  const passed = Timestamp.fromMillis(Date.now() - 1_000);
  await event.update({ songRequestsCloseAt: passed });
  assert.deepEqual((await hosts.list(event.id, ownerUid)).availability,
    { open: false, closedAt: passed.toDate().toISOString(), closedBy: "schedule", closesAt: null });
  // Closing again changes nothing while the schedule has already closed requests.
  assert.equal((await availability.update(event.id, ownerUid, { open: false })).open, false);
  assert.equal(await closedAt(event), null);

  assert.deepEqual(await availability.update(event.id, ownerUid, { open: true }), open);
  assert.equal(await closeAt(event), null);
  assert.equal((await hosts.list(event.id, ownerUid)).availability.open, true, "an expired timer stays cleared");
  assert.equal((await requests.submit(event.id, browser, input({ trackId, name: "Sam" }))).status, "created");

  // Close early while a schedule is ahead, then reopen: the schedule still applies.
  const ahead = new Date(Math.ceil((Date.now() + hourMs) / 1_000) * 1_000);
  await availability.update(event.id, ownerUid, { closesAt: ahead });
  const closedEarly = await availability.update(event.id, ownerUid, { open: false });
  assert.equal(closedEarly.open, false);
  assert.equal(closedEarly.closesAt, ahead.toISOString());
  assert.equal(closedEarly.closedBy, "owner");
  assert.deepEqual(await requests.submit(event.id, browser, input({ trackId: otherTrackId, name: "Sam" })),
    { status: "song_requests_closed" });
  assert.deepEqual(await availability.update(event.id, ownerUid, { open: true }),
    { ...open, closesAt: ahead.toISOString() });
  assert.deepEqual(await auditActions(event), [
    "event_song_requests_reopened", "event_song_requests_close_scheduled",
    "event_song_requests_closed", "event_song_requests_reopened",
  ]);
});

test("the route schedules a closing time, and a page opened earlier can't submit after it", async (t) => {
  const [host, guest, otherHost] = await Promise.all([signIn(), signIn(), signIn()]);
  const { event } = await createEvent(t, host.uid);
  await addMember(event, guest.uid);

  for (const closesAt of [iso(Date.now() - 1_000), iso(Date.now() + maxSongRequestCloseDelayMs + hourMs)]) {
    await expectJson(await put(event.id, host, { closesAt }), 400, "invalid_closing_time");
  }
  await expectJson(await put(event.id, host, { closesAt: "tomorrow" }), 400, "invalid_input");
  await expectJson(await put(event.id, otherHost, { closesAt: iso(Date.now() + hourMs) }), 404, "event_unavailable");
  assert.equal(await closeAt(event), null);

  const closesAt = iso(Math.ceil((Date.now() + hourMs) / 1_000) * 1_000);
  const saved = await expectJson(await put(event.id, host, { closesAt }), 200);
  assert.deepEqual(saved, { ...open, closesAt });

  const guestView = async () => {
    const response = await fetch(`${appOrigin}/api/events/${event.id}`, { headers: { cookie: guest.cookie } });
    assert.equal(response.status, 200);
    return response.json();
  };
  const body = await guestView();
  assert.equal(body.songRequestsOpen, true);
  assert.equal(body.songRequestsClosesAt, closesAt);
  const opened = await (await fetch(`${appOrigin}/events/${event.id}`, { headers: { cookie: guest.cookie } })).text();
  assert.ok(opened.includes('id="event-track-search"'));
  assert.ok(opened.includes("Song requests close"));
  assert.ok(opened.includes(`dateTime="${closesAt}"`));

  // The deadline passes on the server while the guest's page stays open. Moving the saved time into
  // the past stands in for waiting, so the test doesn't depend on how fast the app server responds.
  await event.update({ songRequestsCloseAt: Timestamp.fromMillis(Date.now() - 1_000) });
  const refused = await postRequest(event.id, guest, { trackId, name: "Sam" });
  assert.equal(refused.status, 409);
  assert.equal((await refused.json()).code, "song_requests_closed");
  assert.equal(await requestCount(event), 0);

  const closedView = await guestView();
  assert.equal(closedView.songRequestsOpen, false);
  assert.equal("songRequestsClosesAt" in closedView, false);
  const closedPage = await (await fetch(`${appOrigin}/events/${event.id}`, { headers: { cookie: guest.cookie } })).text();
  assert.ok(closedPage.includes("Song requests are closed."));
  assert.equal(closedPage.includes("Song requests close "), false);

  // Reopening after the timer clears it, so requests stay open.
  assert.deepEqual(await expectJson(await put(event.id, host, { open: true }), 200), open);
  // The app server can't reach Spotify in tests, so an open request gets as far as the lookup.
  const retried = await postRequest(event.id, guest, { trackId, name: "Sam" });
  assert.equal(retried.status, 503, await retried.text());
});

test("pages show a countdown only while a schedule is active and requests are open", async (t) => {
  const [host, guest] = await Promise.all([signIn(), signIn()]);
  const { event } = await createEvent(t, host.uid);
  await addMember(event, guest.uid);
  const guestPage = async () => (await fetch(`${appOrigin}/events/${event.id}`, { headers: { cookie: guest.cookie } })).text();
  const ownerPage = async () => (await fetch(`${appOrigin}/host/events/${event.id}/song-requests`,
    { headers: { cookie: host.cookie } })).text();

  const plain = await guestPage();
  assert.ok(plain.includes('id="event-track-search"'));
  assert.equal(plain.includes("Song requests close"), false);
  const unscheduled = await ownerPage();
  assert.ok(unscheduled.includes("No closing time is set."));
  assert.ok(unscheduled.includes('type="datetime-local"'));
  assert.equal(unscheduled.includes("Remove closing time"), false);

  const closesAt = iso(Math.ceil((Date.now() + 3 * hourMs) / 1_000) * 1_000);
  await expectJson(await put(event.id, host, { closesAt }), 200);
  assert.ok((await guestPage()).includes("Song requests close"));
  const scheduled = await ownerPage();
  assert.ok(scheduled.includes("Requests close automatically at"));
  assert.ok(scheduled.includes("Remove closing time"));

  await expectJson(await put(event.id, host, { open: false }), 200);
  const closedEarly = await guestPage();
  assert.ok(closedEarly.includes("Song requests are closed."));
  assert.equal(closedEarly.includes("Song requests close "), false);

  await expectJson(await put(event.id, host, { open: true }), 200);
  await expectJson(await put(event.id, host, { closesAt: null }), 200);
  assert.equal((await guestPage()).includes("Song requests close"), false);

  // After a scheduled close, the owner page says that a new closing time reopens requests.
  await event.update({ songRequestsCloseAt: Timestamp.now() });
  const passed = await ownerPage();
  assert.ok(passed.includes("The scheduled closing time passed at"));
  assert.ok(passed.includes("Saving a new closing time reopens song requests."));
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
  await new HostSongRequestAvailability(db).update(event.id, ownerUid, { open: false });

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
  assert.equal((await new HostSongRequestAvailability(db).update(event.id, ownerUid, { open: true })).open, true);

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
  const requests = spotifyDuring(() => availability.update(event.id, ownerUid, { open: false }));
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
      availability.update(event.id, ownerUid, { open: false }),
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
    availability.update(event.id, ownerUid, { open: wantOpen })));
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
  assert.equal(songRequestsOpen({}, Date.now()), true);
  assert.equal(songRequestsOpen({ songRequestsClosedAt: null }, Date.now()), true);
  assert.equal(songRequestsOpen({ songRequestsClosedAt: Timestamp.now() }, Date.now()), false);
});

// The shared lookup check runs before the closed check, so a refused submission still spends one lookup from the
// guest's budget. That keeps repeated submissions while closed rate limited, even though Taal never contacts Spotify.
test("a closed submission spends one lookup from the guest's budget", async (t) => {
  const { event, ownerUid } = await createEvent(t);
  const guest = `guest-${randomUUID()}`;
  await addMember(event, guest);
  await new HostSongRequestAvailability(db).update(event.id, ownerUid, { open: false });
  const { requests, lookups } = spotify();
  const before = await lookupCount(event, guest);
  assert.equal((await requests.submit(event.id, { uid: guest, sessionKey: "s" }, input({ trackId, name: "Sam" }))).status,
    "song_requests_closed");
  assert.equal(await lookupCount(event, guest), before + 1);
  assert.deepEqual(lookups, []);
});

test("scheduling refuses the current instant and accepts times just inside the range", async (t) => {
  const { event, ownerUid } = await createEvent(t);
  const availability = new HostSongRequestAvailability(db);

  // The server's clock is read after these values, so "now" has already passed and the far edge is past the limit.
  assert.equal(await availability.update(event.id, ownerUid, { closesAt: new Date(Date.now()) }), "invalid_closing_time");
  assert.equal(await availability.update(event.id, ownerUid, { closesAt: new Date(Date.now() + maxSongRequestCloseDelayMs + 1_000) }),
    "invalid_closing_time");
  for (const ms of [Date.now() + 5_000, Date.now() + maxSongRequestCloseDelayMs - 60_000]) {
    assert.deepEqual(await availability.update(event.id, ownerUid, { closesAt: new Date(ms) }), { ...open, closesAt: iso(ms) });
  }
  assert.ok((await closeAt(event)).toMillis() > Date.now() + maxSongRequestCloseDelayMs - hourMs);
});

test("the owner view switches to a schedule close once the closing time is reached", async (t) => {
  const { event, ownerUid } = await createEvent(t);
  const hosts = new HostSongRequests(db);
  const ahead = Date.now() + hourMs;
  await event.update({ songRequestsCloseAt: Timestamp.fromMillis(ahead) });
  assert.deepEqual((await hosts.list(event.id, ownerUid)).availability, { ...open, closesAt: iso(ahead) });

  const reached = await deadlineNow(event);
  assert.deepEqual((await hosts.list(event.id, ownerUid)).availability,
    { open: false, closedAt: iso(reached), closedBy: "schedule", closesAt: null });
});

test("a manual close followed by a schedule keeps requests closed until reopened", async (t) => {
  const { event, ownerUid } = await createEvent(t);
  const guest = `guest-${randomUUID()}`;
  await addMember(event, guest);
  const { requests } = spotify();
  const browser = { uid: guest, sessionKey: `session-${guest}` };
  const availability = new HostSongRequestAvailability(db);
  const deadline = Math.ceil((Date.now() + hourMs) / 1_000) * 1_000;

  const closed = await availability.update(event.id, ownerUid, { open: false });
  const scheduled = await availability.update(event.id, ownerUid, { closesAt: new Date(deadline) });
  assert.deepEqual(scheduled, { ...closed, closesAt: iso(deadline) });
  assert.equal(scheduled.closedBy, "owner");
  assert.equal((await requests.submit(event.id, browser, input({ trackId, name: "Sam" }))).status, "song_requests_closed");

  // The schedule passes while the manual close is still in place; the owner close is what's reported.
  await deadlineNow(event);
  const view = (await new HostSongRequests(db).list(event.id, ownerUid)).availability;
  assert.deepEqual(view, { open: false, closedAt: closed.closedAt, closedBy: "owner", closesAt: null });
  // Reopening clears both the manual close and the passed schedule.
  assert.deepEqual(await availability.update(event.id, ownerUid, { open: true }), open);
  assert.equal(await closedAt(event), null);
  assert.equal(await closeAt(event), null);
  assert.equal((await requests.submit(event.id, browser, input({ trackId, name: "Sam" }))).status, "created");
});

test("a schedule followed by a manual close reopens to the remaining schedule", async (t) => {
  const { event, ownerUid } = await createEvent(t);
  const guest = `guest-${randomUUID()}`;
  await addMember(event, guest);
  const { requests } = spotify();
  const browser = { uid: guest, sessionKey: `session-${guest}` };
  const availability = new HostSongRequestAvailability(db);
  const deadline = Math.ceil((Date.now() + hourMs) / 1_000) * 1_000;

  await availability.update(event.id, ownerUid, { closesAt: new Date(deadline) });
  await availability.update(event.id, ownerUid, { open: false });
  assert.deepEqual(await availability.update(event.id, ownerUid, { open: true }), { ...open, closesAt: iso(deadline) });
  assert.equal((await requests.submit(event.id, browser, input({ trackId, name: "Sam" }))).status, "created");
  await deadlineNow(event);
  assert.equal((await requests.submit(event.id, browser, input({ trackId: otherTrackId, name: "Sam" }))).status,
    "song_requests_closed");
});

test("changing a schedule that already closed requests reopens them without a reopen entry", async (t) => {
  const { event, ownerUid } = await createEvent(t);
  const availability = new HostSongRequestAvailability(db);
  await event.update({ songRequestsCloseAt: Timestamp.fromMillis(Date.now() - 1_000) });
  assert.equal((await new HostSongRequests(db).list(event.id, ownerUid)).availability.open, false);

  // Current behavior: a later time replaces the passed one, so requests are open again until then.
  const later = new Date(Math.ceil((Date.now() + hourMs) / 1_000) * 1_000);
  assert.deepEqual(await availability.update(event.id, ownerUid, { closesAt: later }), { ...open, closesAt: later.toISOString() });
  assert.deepEqual(await auditActions(event), ["event_song_requests_close_scheduled"]);

  // Clearing a passed schedule reopens them the same way.
  await event.update({ songRequestsCloseAt: Timestamp.fromMillis(Date.now() - 1_000) });
  assert.deepEqual(await availability.update(event.id, ownerUid, { closesAt: null }), open);
  assert.deepEqual(await auditActions(event), ["event_song_requests_close_scheduled", "event_song_requests_close_cleared"]);
});

test("the route accepts only UTC closing times with milliseconds", async (t) => {
  const host = await signIn();
  const { event } = await createEvent(t, host.uid);
  const base = new Date(Math.ceil((Date.now() + 2 * hourMs) / 1_000) * 1_000).toISOString();
  const offsets = [
    base.replace(".000Z", ".000+02:00"),
    base.replace(".000Z", ".000-05:00"),
    base.replace(".000Z", "Z"),
    base.replace(".000Z", ".000"),
    base.replace("Z", "z"),
    base.slice(0, 16),
    base.slice(0, 10),
    Date.parse(base),
  ];
  for (const closesAt of offsets) {
    await expectJson(await put(event.id, host, { closesAt }), 400, "invalid_input");
  }
  assert.equal(await closeAt(event), null);
  assert.equal((await expectJson(await put(event.id, host, { closesAt: base }), 200)).closesAt, base);
});

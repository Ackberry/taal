import assert from "node:assert/strict";
import { createHash, randomBytes, randomUUID } from "node:crypto";
import process from "node:process";
import test from "node:test";
import { setTimeout } from "node:timers/promises";
import { URL } from "node:url";
import { gzipSync } from "node:zlib";
import { getFirestore, Timestamp } from "firebase-admin/firestore";
import { EndingAttendance, eventAccountKey } from "../../src/lib/events/event-participant.ts";
import { encodeTracklist } from "../../src/lib/events/event-tracklist.ts";
import { GuestSongRequests } from "../../src/lib/events/guest-song-requests.ts";
import { GuestTrackSearch } from "../../src/lib/events/guest-track-search.ts";
import { HostSongRequests, hostSongRequestLimit } from "../../src/lib/events/host-song-requests.ts";
import { screenedTerms } from "../../src/lib/events/requester-name-screening.ts";
import { songRequestBurstKey, songRequestBurstLimit, songRequestBurstWindowMs } from "../../src/lib/events/song-request-burst.ts";
import { parseSongRequestInput } from "../../src/lib/events/song-request-input.ts";
import { songRequestGuestLimit } from "../../src/lib/events/song-request-record.ts";
import { getFirebaseAdminApp } from "../../src/lib/firebase/admin.ts";
import { runFirestoreWriteTransaction } from "../../src/lib/firebase/firestore-transaction.ts";
import { SpotifyAppTokens } from "../../src/lib/spotify/app-token.ts";
import { appOrigin, signIn } from "./emulator-session.mjs";

process.env.FIREBASE_AUTH_EMULATOR_HOST = "127.0.0.1:9099";
process.env.FIRESTORE_EMULATOR_HOST = "127.0.0.1:8080";
process.env.NEXT_PUBLIC_FIREBASE_PROJECT_ID = "demo-taal";

const db = getFirestore(getFirebaseAdminApp());
const credentials = { clientId: "test-client", clientSecret: "test-secret" };
const trackId = "4uLU6hMCjMI75M1A2tKUQC";
const otherTrackId = "7ouMYWpwJ422jRcDASZB7P";
const relinkedId = "1111111111111111111111";

async function createEvent(t, ownerUid = `host-${randomUUID()}`, fields = {}) {
  const event = db.collection("events").doc(`test-${randomUUID()}`);
  t.after(() => db.recursiveDelete(event));
  await event.create({ ownerUid, name: "Song request event", startAt: null, listed: false, ...fields });
  return { event, ownerUid };
}

async function addMember(event, uid, details = {}) {
  const ref = event.collection("participants").doc(eventAccountKey(uid));
  await ref.create({
    uid,
    membershipStatus: "active",
    blockedAt: null,
    rsvpStatus: "confirmed",
    waitlistPosition: null,
    joinedAt: Timestamp.now(),
    ...details,
  });
  return ref;
}

const attempts = (event, uid) => event.collection("trackSearchAttempts").doc(eventAccountKey(uid));
const requestDoc = (event, uid, id) => event.collection("songRequests").doc(`${eventAccountKey(uid)}_${id}`);
const requestCount = async (event) => (await event.collection("songRequests").count().get()).data().count;

function catalogTrack(id, extra = {}) {
  return {
    type: "track",
    id,
    name: `Song ${id.slice(0, 4)}`,
    artists: [{ name: "First artist" }],
    album: { name: "Album", images: [] },
    duration_ms: 200_000,
    ...extra,
  };
}

/**
 * Fake Spotify that records track lookups. `beforeLookup` runs while the lookup is in flight,
 * between the first access check and the write transaction.
 */
function spotify({ lookup = (id) => globalThis.Response.json(catalogTrack(id)), beforeLookup, firestore = db } = {}) {
  const lookups = [];
  const send = async (url) => {
    if (url.origin === "https://accounts.spotify.com") {
      return globalThis.Response.json({ access_token: "app-token", token_type: "Bearer", expires_in: 3600 });
    }
    if (url.pathname.startsWith("/v1/search")) return globalThis.Response.json({ tracks: { items: [catalogTrack(trackId)] } });
    const id = url.pathname.split("/").at(-1);
    lookups.push(id);
    await beforeLookup?.(id);
    return lookup(id);
  };
  const tokens = new SpotifyAppTokens(send);
  const service = new GuestSongRequests(credentials, firestore, tokens, send);
  return {
    lookups,
    // Each account sends from one browser unless a test names another session.
    requests: {
      submit: (eventId, uid, body, sessionKey = `session-${uid}`) => service.submit(eventId, { uid, sessionKey }, body),
    },
    searches: new GuestTrackSearch(credentials, db, tokens, send),
  };
}

function input(body) {
  const parsed = parseSongRequestInput(body);
  assert.ok(parsed && !("fields" in parsed), JSON.stringify(body));
  return parsed;
}

test("a confirmed guest's request stores Taal's own track lookup and the normalized name", async (t) => {
  const { event } = await createEvent(t);
  const uid = `guest-${randomUUID()}`;
  await addMember(event, uid);
  const { lookups, requests } = spotify();

  const result = await requests.submit(event.id, uid, input({ trackId, name: "  Ame\u0301lie   B  " }));
  assert.equal(result.status, "created");
  assert.deepEqual(Object.keys(result.request).sort(), ["createdAt", "name", "track"]);
  assert.equal(result.request.name, "Am\u00e9lie B");
  assert.equal(result.request.track.id, trackId);
  assert.equal(result.request.track.name, "Song 4uLU");
  assert.deepEqual(lookups, [trackId]);
  assert.equal((await attempts(event, uid).get()).get("count"), 1);

  const saved = await requestDoc(event, uid, trackId).get();
  const { createdAt, ...fields } = saved.data();
  assert.ok(createdAt instanceof Timestamp);
  assert.equal(createdAt.toDate().toISOString(), result.request.createdAt);
  assert.deepEqual(fields, {
    uid, participantId: eventAccountKey(uid), trackId, track: result.request.track, name: "Am\u00e9lie B",
  });
});

test("one account gets one request per track, but may request several tracks", async (t) => {
  const { event } = await createEvent(t);
  const uid = `guest-${randomUUID()}`;
  await addMember(event, uid);
  const { lookups, requests } = spotify();

  const first = await requests.submit(event.id, uid, input({ trackId, name: "Sam" }));
  assert.equal(first.status, "created");
  // A repeat keeps the original name and does not ask Spotify again.
  const repeat = await requests.submit(event.id, uid, input({ trackId, name: "Someone else" }));
  assert.deepEqual(repeat, { status: "existing", request: first.request });
  assert.deepEqual(lookups, [trackId]);
  assert.equal((await attempts(event, uid).get()).get("count"), 2, "repeats still use the budget");

  assert.equal((await requests.submit(event.id, uid, input({ trackId: otherTrackId, name: "Sam" }))).status, "created");
  assert.equal(await requestCount(event), 2);

  // Another guest's request for the same track is separate.
  const other = `guest-${randomUUID()}`;
  await addMember(event, other);
  assert.equal((await requests.submit(event.id, other, input({ trackId, name: "Alex" }))).status, "created");
  assert.equal(await requestCount(event), 3);
});

test("parallel identical submissions create exactly one request", async (t) => {
  const { event } = await createEvent(t);
  const uid = `guest-${randomUUID()}`;
  await addMember(event, uid);
  const { requests } = spotify();

  const results = await Promise.all(Array.from({ length: 5 }, (_, index) => (
    requests.submit(event.id, uid, input({ trackId, name: `Name ${index}` }))
  )));
  const statuses = results.map(({ status }) => status).sort();
  assert.deepEqual(statuses, ["created", "existing", "existing", "existing", "existing"]);
  assert.equal(await requestCount(event), 1);
  const created = results.find(({ status }) => status === "created");
  for (const result of results) assert.deepEqual(result.request, created.request);
  assert.equal((await requestDoc(event, uid, trackId).get()).get("name"), created.request.name);
});

test("a track Spotify cannot supply is refused without storing a request", async (t) => {
  const { event } = await createEvent(t);
  const uid = `guest-${randomUUID()}`;
  await addMember(event, uid);
  for (const lookup of [
    () => globalThis.Response.json({ error: { status: 404 } }, { status: 404 }),
    () => globalThis.Response.json(catalogTrack(trackId, { is_playable: false })),
    () => globalThis.Response.json(catalogTrack("0000000000000000000000", { linked_from: { id: "2222222222222222222222" } })),
  ]) {
    const { requests } = spotify({ lookup });
    assert.deepEqual(await requests.submit(event.id, uid, input({ trackId, name: "Sam" })), { status: "track_unavailable" });
  }
  assert.equal(await requestCount(event), 0);

  const { requests } = spotify({ lookup: () => globalThis.Response.json({}, { status: 500 }) });
  await assert.rejects(requests.submit(event.id, uid, input({ trackId, name: "Sam" })), { code: "spotify_unavailable" });
  assert.equal(await requestCount(event), 0);
});

test("guests without a confirmed RSVP, hosts, and outsiders are refused before Spotify", async (t) => {
  const { event, ownerUid } = await createEvent(t);
  const { lookups, requests } = spotify();
  const cases = [
    [{ rsvpStatus: "waitlisted", waitlistPosition: 1 }, "confirmed_rsvp_required"],
    [{ rsvpStatus: "none" }, "confirmed_rsvp_required"],
    [{ membershipStatus: "canceled", rsvpStatus: "none" }, "event_unavailable"],
    [{ membershipStatus: "removed", blockedAt: Timestamp.now(), rsvpStatus: "none" }, "event_unavailable"],
    [{ blockedAt: Timestamp.now() }, "event_unavailable"],
  ];
  const body = input({ trackId, name: "Sam" });
  for (const [details, status] of cases) {
    const uid = `guest-${randomUUID()}`;
    await addMember(event, uid, details);
    assert.deepEqual(await requests.submit(event.id, uid, body), { status }, JSON.stringify(details));
    assert.equal((await attempts(event, uid).get()).exists, false);
  }
  assert.deepEqual(await requests.submit(event.id, ownerUid, body), { status: "confirmed_rsvp_required" });
  await addMember(event, ownerUid);
  assert.deepEqual(await requests.submit(event.id, ownerUid, body), { status: "confirmed_rsvp_required" });
  const outsider = `guest-${randomUUID()}`;
  for (const eventId of [event.id, `test-${randomUUID()}`, "Bad_ID", "../events"]) {
    assert.deepEqual(await requests.submit(eventId, outsider, body), { status: "event_unavailable" }, eventId);
  }
  assert.deepEqual(lookups, []);
  assert.equal(await requestCount(event), 0);
});

test("access lost or requests closed while Spotify answers stops the request", async (t) => {
  const { event } = await createEvent(t);
  const changes = [
    [{ membershipStatus: "canceled", rsvpStatus: "none" }, "event_unavailable"],
    [{ membershipStatus: "removed", blockedAt: Timestamp.now(), rsvpStatus: "none" }, "event_unavailable"],
    [{ rsvpStatus: "waitlisted", waitlistPosition: 3 }, "confirmed_rsvp_required"],
  ];
  for (const [change, status] of changes) {
    const uid = `guest-${randomUUID()}`;
    const member = await addMember(event, uid);
    const { lookups, requests } = spotify({ beforeLookup: () => member.update(change) });
    assert.deepEqual(await requests.submit(event.id, uid, input({ trackId, name: "Sam" })), { status }, JSON.stringify(change));
    assert.deepEqual(lookups, [trackId]);
  }

  const uid = `guest-${randomUUID()}`;
  await addMember(event, uid);
  const { requests } = spotify({ beforeLookup: () => event.update({ songRequestsClosedAt: Timestamp.now() }) });
  assert.deepEqual(await requests.submit(event.id, uid, input({ trackId, name: "Sam" })), { status: "song_requests_closed" });
  assert.equal(await requestCount(event), 0);
});

test("closed requests refuse new tracks before Spotify but still answer an existing request", async (t) => {
  const { event } = await createEvent(t);
  const uid = `guest-${randomUUID()}`;
  await addMember(event, uid);
  const { lookups, requests } = spotify();
  const first = await requests.submit(event.id, uid, input({ trackId, name: "Sam" }));
  assert.equal(first.status, "created");

  await event.update({ songRequestsClosedAt: Timestamp.now() });
  assert.deepEqual(await requests.submit(event.id, uid, input({ trackId: otherTrackId, name: "Sam" })),
    { status: "song_requests_closed" });
  assert.deepEqual(lookups, [trackId]);
  assert.deepEqual(await requests.submit(event.id, uid, input({ trackId, name: "Changed" })),
    { status: "existing", request: first.request });
  assert.equal(await requestCount(event), 1);

  // Reopening (clearing the field) accepts new requests again.
  await event.update({ songRequestsClosedAt: null });
  assert.equal((await requests.submit(event.id, uid, input({ trackId: otherTrackId, name: "Sam" }))).status, "created");
});

test("a relinked track is stored under the ID Spotify returned and matched by either ID", async (t) => {
  const { event } = await createEvent(t);
  const uid = `guest-${randomUUID()}`;
  await addMember(event, uid);
  const lookup = (id) => globalThis.Response.json(id === trackId
    ? catalogTrack(relinkedId, { linked_from: { id: trackId } })
    : catalogTrack(id));
  const { lookups, requests } = spotify({ lookup });

  const created = await requests.submit(event.id, uid, input({ trackId, name: "Sam" }));
  assert.equal(created.status, "created");
  assert.equal(created.request.track.id, relinkedId);
  const saved = await requestDoc(event, uid, relinkedId).get();
  assert.equal(saved.get("trackId"), relinkedId);
  assert.equal((await requestDoc(event, uid, trackId).get()).exists, false);

  assert.deepEqual(await requests.submit(event.id, uid, input({ trackId, name: "Again" })),
    { status: "existing", request: created.request });
  assert.deepEqual(await requests.submit(event.id, uid, input({ trackId: relinkedId, name: "Again" })),
    { status: "existing", request: created.request });
  // The original ID needs a lookup to discover the relink; the returned ID is answered from Firestore.
  assert.deepEqual(lookups, [trackId, trackId]);
  assert.equal(await requestCount(event), 1);
});

test("song requests share the guest's lookup budget with search", async (t) => {
  const { event } = await createEvent(t);
  const uid = `guest-${randomUUID()}`;
  await addMember(event, uid);
  await attempts(event, uid).set({ count: 28, resetsAt: Timestamp.fromMillis(Date.now() + 60_000) });
  const { lookups, requests, searches } = spotify();

  assert.equal((await searches.search(event.id, uid, "song")).status, "found");
  assert.equal((await requests.submit(event.id, uid, input({ trackId, name: "Sam" }))).status, "created");
  for (const body of [{ trackId, name: "Sam" }, { trackId: otherTrackId, name: "Sam" }]) {
    const limited = await requests.submit(event.id, uid, input(body));
    assert.equal(limited.status, "rate_limited");
    assert.ok(limited.retryAfter >= 1 && limited.retryAfter <= 60, String(limited.retryAfter));
  }
  assert.equal((await searches.search(event.id, uid, "song")).status, "rate_limited");
  assert.deepEqual(lookups, [trackId]);
  assert.equal(await requestCount(event), 1);
  assert.equal((await attempts(event, uid).get()).get("count"), 30);
});

test("only the owner can list requests, oldest first", async (t) => {
  const { event, ownerUid } = await createEvent(t);
  const { requests } = spotify();
  const guests = [`guest-${randomUUID()}`, `guest-${randomUUID()}`];
  for (const [index, uid] of guests.entries()) {
    await addMember(event, uid);
    assert.equal((await requests.submit(event.id, uid, input({ trackId, name: `Guest ${index}` }))).status, "created");
  }
  assert.equal((await requests.submit(event.id, guests[0], input({ trackId: otherTrackId, name: "Guest 0" }))).status,
    "created");

  const hosts = new HostSongRequests(db);
  const { requests: list, truncated } = await hosts.list(event.id, ownerUid);
  assert.equal(truncated, false);
  assert.deepEqual(list.map(({ name, track }) => [name, track.id]),
    [["Guest 0", trackId], ["Guest 1", trackId], ["Guest 0", otherTrackId]]);
  assert.deepEqual(Object.keys(list[0]).sort(), ["createdAt", "id", "name", "track", "version"]);
  assert.equal(list[0].id, `${eventAccountKey(guests[0])}_${trackId}`);
  const capped = await hosts.list(event.id, ownerUid, 2);
  assert.deepEqual(capped.requests.map(({ name }) => name), ["Guest 0", "Guest 1"]);
  assert.equal(capped.truncated, true);
  assert.equal((await hosts.list(event.id, ownerUid, 3)).truncated, false);
  for (const uid of [...guests, `host-${randomUUID()}`]) assert.equal(await hosts.list(event.id, uid), null);
  assert.equal(await hosts.list("Bad_ID", ownerUid), null);
  assert.equal(await hosts.list(`test-${randomUUID()}`, ownerUid), null);
});

function post(eventId, account, body, { origin = appOrigin, contentType = "application/json" } = {}) {
  return fetch(`${appOrigin}/api/events/${encodeURIComponent(eventId)}/song-requests`, {
    method: "POST",
    headers: { origin, "content-type": contentType, ...(account && { cookie: account.cookie }) },
    body: typeof body === "string" ? body : JSON.stringify(body),
  });
}

async function expectJson(response, status, code) {
  const text = await response.text();
  assert.equal(response.status, status, text);
  assert.equal(response.headers.get("cache-control"), "no-store");
  const body = JSON.parse(text);
  if (code) assert.equal(body.code, code, text);
  for (const secret of ["test-secret", "test-client", "access_token"]) assert.equal(text.includes(secret), false);
  return body;
}

test("the request route checks origin, session, content type, and input before the event", async (t) => {
  const [host, guest, outsider] = await Promise.all([signIn(), signIn(), signIn()]);
  const { event } = await createEvent(t, host.uid);
  await addMember(event, guest.uid);
  const valid = { trackId, name: "Sam" };

  await expectJson(await post(event.id, guest, valid, { origin: "https://example.test" }), 403, "invalid_origin");
  await expectJson(await post(event.id, null, valid), 401, "sign_in_required");
  await expectJson(await post(event.id, guest, valid, { contentType: "text/plain" }), 415, "invalid_content_type");

  for (const body of ["{", "null", "[]", '"Sam"', JSON.stringify({ ...valid, track: { name: "Forged" } }),
    JSON.stringify({ ...valid, uid: outsider.uid })]) {
    const error = await expectJson(await post(event.id, guest, body), 400, "invalid_input");
    assert.equal(error.fields, undefined, body);
  }
  const fieldCases = [
    [{ trackId, name: "" }, { name: "blank" }],
    [{ trackId, name: " \u00a0 " }, { name: "blank" }],
    [{ trackId, name: "\u0301" }, { name: "blank" }],
    [{ trackId, name: "x".repeat(41) }, { name: "too_long" }],
    [{ trackId, name: "Sam\nJones" }, { name: "invalid" }],
    [{ trackId, name: "Sam\u2028Jones" }, { name: "invalid" }],
    [{ trackId, name: "\u202eSam" }, { name: "invalid" }],
    [{ trackId, name: 7 }, { name: "invalid" }],
    [{ trackId: "short", name: "Sam" }, { trackId: "invalid" }],
    [{ trackId: `../../v1/me/${"a".repeat(11)}`, name: "Sam" }, { trackId: "invalid" }],
    [{ name: "" }, { trackId: "invalid", name: "blank" }],
  ];
  for (const [body, fields] of fieldCases) {
    const error = await expectJson(await post(event.id, guest, body), 400, "invalid_input");
    assert.deepEqual(error.fields, fields, JSON.stringify(body));
    assert.equal(typeof error.message, "string");
  }
  assert.equal((await attempts(event, guest.uid).get()).exists, false, "invalid input is not counted");
  assert.equal(await requestCount(event), 0);
});

test("the request route refuses ineligible accounts and closed events, and answers repeats", async (t) => {
  const [host, guest, waitlisted, outsider] = await Promise.all([signIn(), signIn(), signIn(), signIn()]);
  const { event } = await createEvent(t, host.uid);
  await addMember(event, guest.uid);
  await addMember(event, waitlisted.uid, { rsvpStatus: "waitlisted", waitlistPosition: 1 });
  const valid = { trackId, name: "Sam" };

  await expectJson(await post(event.id, waitlisted, valid), 403, "confirmed_rsvp_required");
  await expectJson(await post(event.id, host, valid), 403, "confirmed_rsvp_required");
  await expectJson(await post(event.id, outsider, valid), 404, "event_unavailable");
  await expectJson(await post(`test-${randomUUID()}`, guest, valid), 404, "event_unavailable");
  await expectJson(await post("Bad_ID", guest, valid), 404, "event_unavailable");

  // Next.js runs with placeholder Spotify credentials, so a new track fails at the lookup.
  // Forty emoji are forty characters.
  await expectJson(await post(event.id, guest, { trackId, name: "🎧".repeat(40) }), 503, "spotify_unavailable");
  assert.equal(await requestCount(event), 0);

  // A stored request is answered without Spotify, with the original name and no other fields.
  const track = { id: trackId, name: "Song", artists: ["Artist"], album: null, imageUrl: null, durationMs: null,
    url: `https://open.spotify.com/track/${trackId}` };
  const createdAt = Timestamp.fromDate(new Date("2031-01-02T03:04:05.000Z"));
  await requestDoc(event, guest.uid, trackId).create({
    uid: guest.uid, participantId: eventAccountKey(guest.uid), trackId, track, name: "Original", createdAt,
  });
  assert.deepEqual(await expectJson(await post(event.id, guest, { trackId, name: "Other" }), 200),
    {
      request: { track, name: "Original", createdAt: createdAt.toDate().toISOString() },
      event: { name: "Song request event", details: { startAt: null } },
    });

  await event.update({ songRequestsClosedAt: Timestamp.now() });
  await expectJson(await post(event.id, guest, { trackId: otherTrackId, name: "Sam" }), 409, "song_requests_closed");
  assert.equal((await expectJson(await post(event.id, guest, valid), 200)).request.name, "Original");
  assert.equal(await requestCount(event), 1);

  await attempts(event, guest.uid).set({ count: 30, resetsAt: Timestamp.fromMillis(Date.now() + 42_000) });
  const limited = await post(event.id, guest, valid);
  const body = await expectJson(limited, 429, "rate_limited");
  const retryAfter = Number(limited.headers.get("retry-after"));
  assert.ok(retryAfter >= 40 && retryAfter <= 42, String(retryAfter));
  assert.match(body.message, /^Too many song lookups\. Try again in 4[0-2] seconds\.$/);
});

test("only the signed-in owner can read the request list", async (t) => {
  const [host, otherHost, guest, outsider] = await Promise.all([signIn(), signIn(), signIn(), signIn()]);
  const { event } = await createEvent(t, host.uid);
  await createEvent(t, otherHost.uid);
  await addMember(event, guest.uid);
  const track = { id: trackId, name: "Song", artists: ["Artist"], album: null, imageUrl: null, durationMs: null,
    url: `https://open.spotify.com/track/${trackId}` };
  await requestDoc(event, guest.uid, trackId).create({
    uid: guest.uid, participantId: eventAccountKey(guest.uid), trackId, track, name: "Sam",
    createdAt: Timestamp.fromDate(new Date("2031-01-02T03:04:05.000Z")),
  });
  const list = (account, eventId = event.id) => fetch(`${appOrigin}/api/host/events/${eventId}/song-requests`, {
    headers: account ? { cookie: account.cookie } : {},
  });

  const response = await list(host);
  assert.equal(response.status, 200);
  assert.equal(response.headers.get("cache-control"), "private, no-store");
  const body = await response.json();
  const { version } = body.requests[0];
  assert.match(version, /^\d+\.\d{9}$/);
  assert.deepEqual(body, { requests: [{
    id: `${eventAccountKey(guest.uid)}_${trackId}`, name: "Sam", track, createdAt: "2031-01-02T03:04:05.000Z", version,
  }], truncated: false, availability: { open: true, closedAt: null, closedBy: null, closesAt: null } });

  for (const account of [otherHost, guest, outsider]) {
    const refused = await list(account);
    assert.equal(refused.status, 404);
    assert.equal(refused.headers.get("cache-control"), "private, no-store");
    const text = await refused.text();
    assert.equal(JSON.parse(text).code, "event_unavailable");
    assert.equal(text.includes("Sam"), false);
  }
  assert.equal((await list(null)).status, 401);
  assert.equal((await list(host, "Bad_ID")).status, 404);
});

test("the owner review counts past the flat list limit, including requests with equal submission times", async (t) => {
  const { event, ownerUid } = await createEvent(t);
  const track = { id: trackId, name: "Song", artists: ["First artist", "Second artist"] };
  const createdAt = Timestamp.fromMillis(1000);
  const batch = db.batch();
  for (let index = 0; index < hostSongRequestLimit; index++) {
    const uid = `guest-${index}`;
    batch.create(requestDoc(event, uid, trackId), {
      uid, participantId: eventAccountKey(uid), trackId, track, name: "Sam", createdAt,
    });
  }
  await batch.commit();
  const uid = "extra-guest";
  await requestDoc(event, uid, trackId).create({
    uid, participantId: eventAccountKey(uid), trackId, track, name: "Sam", createdAt,
  });

  const hosts = new HostSongRequests(db);
  assert.equal((await hosts.list(event.id, ownerUid)).truncated, true);
  const review = await hosts.review(event.id, ownerUid);
  assert.equal(review.status, "ready");
  assert.equal(review.tracks.length, 1);
  const [row] = review.tracks;
  assert.deepEqual(row.track, track);
  assert.equal(row.requestCount, hostSongRequestLimit + 1);
  assert.equal(row.submissions.length, hostSongRequestLimit + 1);
  assert.equal(new Set(row.submissions.map(({ id }) => id)).size, hostSongRequestLimit + 1);
});

test("the review route is owner-only and groups synced tracks separately", async (t) => {
  const [host, guest, otherHost] = await Promise.all([signIn(), signIn(), signIn()]);
  const { event } = await createEvent(t, host.uid);
  await createEvent(t, otherHost.uid);
  await addMember(event, guest.uid);
  const readReview = (account, eventId = event.id) => fetch(
    `${appOrigin}/api/host/events/${eventId}/song-requests/review`,
    { headers: account ? { cookie: account.cookie } : {} },
  );
  async function expectReview(account, status, eventId) {
    const response = await readReview(account, eventId);
    assert.equal(response.status, status, await response.clone().text());
    assert.equal(response.headers.get("cache-control"), "private, no-store");
    return response.json();
  }

  async function readPage(account) {
    return fetch(`${appOrigin}/host/events/${event.id}/song-requests/review`, {
      headers: account ? { cookie: account.cookie } : {},
      redirect: "manual",
    });
  }

  const empty = { status: "ready", eventName: "Song request event", tracks: [], linked: [] };
  assert.deepEqual(await expectReview(host, 200), empty);
  const emptyPage = await readPage(host);
  assert.equal(emptyPage.status, 200);
  assert.match(await emptyPage.text(), /No pending song requests/);

  const { requests } = spotify();
  const first = await requests.submit(event.id, guest.uid, input({ trackId, name: "Sam" }));
  const second = await requests.submit(event.id, guest.uid, input({ trackId: otherTrackId, name: "Sam" }));
  assert.equal(first.status, "created");
  assert.equal(second.status, "created");
  const beforeSync = await expectReview(host, 200);
  assert.equal(beforeSync.tracks.length, 2);
  const [linked, pending] = beforeSync.tracks;
  assert.equal(pending.track.id, otherTrackId);
  assert.equal(pending.requestCount, 1);
  assert.equal(pending.submissions[0].id, requestDoc(event, guest.uid, otherTrackId).id);
  assert.equal(pending.submissions[0].name, "Sam");
  assert.equal(pending.submissions[0].createdAt, second.request.createdAt);
  assert.match(pending.submissions[0].version, /^\d+\.\d{9}$/);

  await event.update({ spotifyPlaylist: { id: "playlist", name: "Playlist", accountId: "account" } });
  assert.deepEqual(await expectReview(host, 200), {
    status: "tracklist_sync_required", eventName: empty.eventName,
  });
  assert.match(await (await readPage(host)).text(), /Sync the linked playlist to see which tracks are pending/);

  const [part] = encodeTracklist([linked.track]);
  const partRef = event.collection("tracklistParts").doc("0");
  await partRef.create({ data: part });
  await event.update({ spotifyTracklist: { revision: "initial", partCount: 1 } });
  assert.deepEqual(await expectReview(host, 200), { ...empty, tracks: [pending], linked: [linked] });
  const ownerPage = await readPage(host);
  assert.equal(ownerPage.status, 200);
  const ownerHtml = await ownerPage.text();
  assert.ok(ownerHtml.includes(second.request.track.name));
  assert.ok(ownerHtml.includes(first.request.track.name));

  const [emptyPart] = encodeTracklist([]);
  await partRef.set({ data: emptyPart });
  const readyReview = await expectReview(host, 200);
  assert.equal(readyReview.tracks.length, 2);
  await event.update({ songRequestsClosedAt: Timestamp.now() });
  assert.deepEqual(await expectReview(host, 200), readyReview);

  assert.equal((await expectReview(null, 401)).code, "sign_in_required");
  assert.equal((await readPage(null)).headers.get("location"),
    `/?returnTo=${encodeURIComponent(`/host/events/${encodeURIComponent(event.id)}/song-requests/review`)}`);
  for (const account of [guest, otherHost]) {
    const denied = await expectReview(account, 404);
    assert.deepEqual(denied, { code: "event_unavailable", message: "This event is unavailable." });
    const page = await readPage(account);
    assert.equal(page.status, 404);
    assert.ok(!(await page.text()).includes(second.request.track.name));
  }
  assert.equal((await expectReview(host, 404, "Bad_ID")).code, "event_unavailable");
  assert.equal((await expectReview(host, 404, `test-${randomUUID()}`)).code, "event_unavailable");
});

test("only the owner can remove one submission without changing the linked playlist", async (t) => {
  const [host, guest, other] = await Promise.all([signIn(), signIn(), signIn()]);
  const linked = {
    spotifyPlaylist: { id: "playlist", name: "Playlist", accountId: "account" },
    spotifyTracklist: { revision: randomUUID(), partCount: 1 },
  };
  const { event } = await createEvent(t, host.uid, linked);
  const { event: elsewhere } = await createEvent(t, host.uid);
  const tracklist = event.collection("tracklistParts").doc("0");
  const synced = { data: gzipSync(JSON.stringify([{ id: trackId, name: "Song", artists: ["Artist"] }])) };
  await Promise.all([
    addMember(event, guest.uid), addMember(event, other.uid), addMember(elsewhere, guest.uid),
    tracklist.create(synced),
  ]);
  const { requests } = spotify();
  await submitAs(requests, event, guest);
  await submitAs(requests, elsewhere, guest);
  assert.equal((await requests.submit(event.id, other.uid, input({ trackId, name: "Alex" }))).status, "created");

  const hosts = new HostSongRequests(db);
  const list = async () => (await hosts.list(event.id, host.uid)).requests;
  const [target, remaining] = await list();
  const remove = (account, {
    eventId = event.id, id = target.id, version = target.version, origin = appOrigin,
  } = {}) => {
    const url = new URL(`/api/host/events/${eventId}/song-requests/${encodeURIComponent(id)}`, appOrigin);
    url.searchParams.set("version", version);
    return fetch(url, { method: "DELETE", headers: { origin, ...(account && { cookie: account.cookie }) } });
  };

  for (const [response, status, code] of [
    [await remove(host, { origin: "https://example.test" }), 403, "invalid_origin"],
    [await remove(null), 401, "sign_in_required"],
    [await remove(guest), 404, "event_unavailable"],
    [await remove(host, { id: "bad-id" }), 400, "invalid_input"],
    [await remove(host, { version: "" }), 400, "invalid_input"],
    [await remove(host, { eventId: elsewhere.id }), 409, "request_changed"],
  ]) {
    assert.equal(response.status, status);
    assert.equal(response.headers.get("cache-control"), "private, no-store");
    assert.equal((await response.json()).code, code);
  }
  assert.deepEqual(await list(), [target, remaining]);

  for (const response of await Promise.all([remove(host), remove(host)])) {
    assert.equal(response.status, 204, await response.text());
    assert.equal(response.headers.get("cache-control"), "private, no-store");
  }
  assert.deepEqual((await list()).map(({ name }) => name), ["Alex"]);
  assert.equal(await requestCount(elsewhere), 1);

  await submitAs(requests, event, guest);
  const stale = await remove(host);
  assert.equal(stale.status, 409);
  assert.equal((await stale.json()).code, "request_changed");
  const fresh = await list();
  assert.equal(fresh.length, 2);

  for (const { id, version } of fresh) {
    assert.equal((await remove(host, { id, version })).status, 204);
  }
  assert.deepEqual(await list(), []);
  assert.deepEqual((await tracklist.get()).data(), synced);
  assert.deepEqual((await event.get()).get("spotifyTracklist"), linked.spotifyTracklist);
});

test("the host review groups requests and keeps a linked track with zero requests", async (t) => {
  const [host, guest, other] = await Promise.all([signIn(), signIn(), signIn()]);
  const { event } = await createEvent(t, host.uid, {
    spotifyPlaylist: { id: "playlist", name: "Playlist", accountId: "account" },
    spotifyTracklist: { revision: randomUUID(), partCount: 1 },
  });
  const linked = { id: otherTrackId, name: "Linked song", artists: ["Artist"] };
  await Promise.all([
    addMember(event, guest.uid),
    addMember(event, other.uid),
    event.collection("tracklistParts").doc("0").create({ data: gzipSync(JSON.stringify([linked, linked])) }),
  ]);
  const { requests } = spotify();
  for (const [account, id, name] of [[guest, trackId, "Sam"], [other, trackId, "Alex"], [guest, otherTrackId, "Jo"]]) {
    assert.equal((await requests.submit(event.id, account.uid, input({ trackId: id, name }))).status, "created");
  }

  const getPage = (account) => fetch(`${appOrigin}/host/events/${event.id}/song-requests/review`, {
    headers: { cookie: account.cookie },
  });
  const getSections = async () => {
    const response = await getPage(host);
    assert.equal(response.status, 200);
    const page = await response.text();
    const section = (id) => {
      const html = page.match(new RegExp(`<section[^>]+aria-labelledby="${id}"[^>]*>([\\s\\S]*?)</section>`))?.[1];
      assert.ok(html, id);
      return html;
    };
    return { pending: section("pending-requests"), linked: section("linked-tracks") };
  };
  const ownerRequests = (await new HostSongRequests(db).list(event.id, host.uid)).requests;
  const remove = async (name) => {
    const { id, version } = ownerRequests.find((request) => request.name === name);
    const response = await fetch(`${appOrigin}/api/host/events/${event.id}/song-requests/${id}?version=${version}`, {
      method: "DELETE", headers: { cookie: host.cookie, origin: appOrigin },
    });
    assert.equal(response.status, 204, await response.text());
  };

  const before = await getSections();
  assert.match(before.pending, />2 requests</);
  assert.match(before.pending, /aria-label="Remove request from Sam for Song 4uLU"/);
  assert.match(before.pending, /aria-label="Remove request from Alex for Song 4uLU"/);
  assert.doesNotMatch(before.pending, /Linked song/);
  assert.match(before.linked, />1 request</);
  assert.match(before.linked, /aria-label="Remove request from Jo for Linked song"/);
  // Disclosures are named by their visible count followed by the song.
  assert.match(before.pending, /<summary aria-label="2 requests for Song 4uLU by First artist">2 requests<\/summary>/);
  assert.match(before.linked, /<summary aria-label="1 request for Linked song by Artist">1 request<\/summary>/);
  assert.equal(before.linked.split(`href="https://open.spotify.com/track/${otherTrackId}"`).length - 1, 1);

  await remove("Sam");
  const afterOne = await getSections();
  assert.match(afterOne.pending, />1 request</);
  assert.match(afterOne.pending, /aria-label="Remove request from Alex for Song 4uLU"/);
  assert.doesNotMatch(afterOne.pending, /Sam/);

  await remove("Alex");
  await remove("Jo");
  const afterLast = await getSections();
  assert.match(afterLast.pending, /No pending song requests/);
  assert.doesNotMatch(afterLast.pending, /Song 4uLU/);
  assert.match(afterLast.linked, /Linked song/);
  assert.match(afterLast.linked, />0 requests</);
  assert.doesNotMatch(afterLast.linked, /Remove request/);
  const refused = await getPage(guest);
  assert.equal(refused.status, 404);
  assert.doesNotMatch(await refused.text(), /Linked song/);
});

test("guests who enter the same name get distinct remove buttons on the host review", async (t) => {
  const [host, first, second] = await Promise.all([signIn(), signIn(), signIn()]);
  const { event } = await createEvent(t, host.uid, {
    spotifyPlaylist: { id: "playlist", name: "Playlist", accountId: "account" },
    spotifyTracklist: { revision: randomUUID(), partCount: 1 },
  });
  await Promise.all([
    addMember(event, first.uid),
    addMember(event, second.uid),
    event.collection("tracklistParts").doc("0").create({ data: gzipSync(JSON.stringify([])) }),
  ]);
  const { requests } = spotify();
  for (const account of [first, second]) {
    assert.equal((await requests.submit(event.id, account.uid, input({ trackId, name: "Sam" }))).status, "created");
  }

  const response = await fetch(`${appOrigin}/host/events/${event.id}/song-requests/review`, { headers: { cookie: host.cookie } });
  assert.equal(response.status, 200);
  const names = [...(await response.text()).matchAll(/aria-label="(Remove request from Sam for Song 4uLU[^"]*)"/g)].map(([, name]) => name);
  assert.equal(names.length, 2);
  assert.equal(new Set(names).size, 2);
  // The extra detail is the request time the page already shows next to each button.
  for (const name of names) assert.match(name, /, requested \w{3}, \d{2} \w{3} \d{4} \d{2}:\d{2}:\d{2} GMT/);
});

// Screened names are built from the list so these tests never spell a term out.
const screenedName = screenedTerms[0].term;
const disguisedNames = [
  screenedName.toUpperCase(),
  `DJ ${Array.from(screenedName).join(".")}`,
  Array.from(screenedName, (char) => ({ a: "4", e: "3", i: "1", o: "0" })[char] ?? char).join(""),
];

test("a flagged name is refused before Spotify, and a corrected name requests the same track", async (t) => {
  const { event } = await createEvent(t);
  const uid = `guest-${randomUUID()}`;
  await addMember(event, uid);
  const { lookups, requests } = spotify();

  for (const name of [screenedName, ...disguisedNames]) {
    assert.deepEqual(parseSongRequestInput({ trackId, name }), { fields: { name: "flagged" } });
  }
  const corrected = await requests.submit(event.id, uid, input({ trackId, name: "Sam" }));
  assert.equal(corrected.status, "created");
  assert.equal(corrected.request.name, "Sam");
  assert.equal(await requestCount(event), 1);
  assert.equal((await requestDoc(event, uid, trackId).get()).get("name"), "Sam");
  assert.deepEqual(lookups, [trackId]);
});

test("the request route refuses flagged names without counting, storing, or echoing them", async (t) => {
  const [host, guest, waitlisted, outsider] = await Promise.all([signIn(), signIn(), signIn(), signIn()]);
  const { event } = await createEvent(t, host.uid);
  await addMember(event, guest.uid);
  await addMember(event, waitlisted.uid, { rsvpStatus: "waitlisted", waitlistPosition: 1 });

  const expectFlagged = async (response, name) => {
    const text = await response.text();
    assert.equal(response.status, 400, text);
    assert.equal(response.headers.get("cache-control"), "no-store");
    assert.deepEqual(JSON.parse(text), {
      code: "invalid_input", message: "Choose a different name.", fields: { name: "flagged" },
    });
    assert.equal(text.toLowerCase().includes(screenedName), false);
    assert.equal(text.includes(name), false);
  };
  for (const name of [screenedName, ...disguisedNames]) {
    await expectFlagged(await post(event.id, guest, { trackId, name }), name);
  }
  // Screening is part of input validation, so it answers before the event or the account is checked.
  for (const [eventId, account] of [[event.id, waitlisted], [event.id, outsider], [event.id, host],
    [`test-${randomUUID()}`, guest]]) {
    await expectFlagged(await post(eventId, account, { trackId, name: screenedName }), screenedName);
  }
  // Within the length limit a flagged name is flagged; past it, the length problem is reported.
  const padded = `${screenedName} ${"x".repeat(39 - screenedName.length)}`;
  assert.equal([...padded].length, 40);
  await expectFlagged(await post(event.id, guest, { trackId, name: padded }), padded);
  const long = await expectJson(await post(event.id, guest, { trackId, name: `${padded}x` }), 400, "invalid_input");
  assert.deepEqual(long.fields, { name: "too_long" });

  for (const account of [guest, waitlisted, outsider, host]) {
    assert.equal((await attempts(event, account.uid).get()).exists, false);
  }
  assert.equal(await requestCount(event), 0);

  // The corrected name passes screening and reaches the Spotify lookup.
  await expectJson(await post(event.id, guest, { trackId, name: "Sam" }), 503, "spotify_unavailable");
});

test("a flagged name is refused even when the account already requested the track", async (t) => {
  const [host, guest] = await Promise.all([signIn(), signIn()]);
  const { event } = await createEvent(t, host.uid);
  await addMember(event, guest.uid);
  const track = { id: trackId, name: "Song", artists: ["Artist"], album: null, imageUrl: null, durationMs: null,
    url: `https://open.spotify.com/track/${trackId}` };
  const saved = requestDoc(event, guest.uid, trackId);
  await saved.create({
    uid: guest.uid, participantId: eventAccountKey(guest.uid), trackId, track, name: "Original",
    createdAt: Timestamp.fromDate(new Date("2031-01-02T03:04:05.000Z")),
  });
  const before = (await saved.get()).data();

  const refused = await expectJson(await post(event.id, guest, { trackId, name: screenedName }), 400, "invalid_input");
  assert.deepEqual(refused.fields, { name: "flagged" });
  assert.deepEqual((await saved.get()).data(), before);
  assert.equal((await expectJson(await post(event.id, guest, { trackId, name: "Sam" }), 200)).request.name, "Original");
  assert.equal(await requestCount(event), 1);
});

// Distinct valid track IDs for filling a browser's window.
const tracks = Array.from({ length: 8 }, (_, index) => `${String(index).repeat(2)}${"A".repeat(20)}`);
const burstDoc = (event, sessionKey) => event.collection("songRequestBursts").doc(songRequestBurstKey(sessionKey));

test("a browser can send five new requests per event before the burst limit refuses more", async (t) => {
  const { event } = await createEvent(t);
  const uid = `guest-${randomUUID()}`;
  await addMember(event, uid);
  const { lookups, requests } = spotify();
  const started = Date.now();

  for (const id of tracks.slice(0, songRequestBurstLimit)) {
    assert.equal((await requests.submit(event.id, uid, input({ trackId: id, name: "Sam" }))).status, "created", id);
  }
  const window = (await burstDoc(event, `session-${uid}`).get()).data();
  assert.equal(window.count, songRequestBurstLimit);
  assert.ok(Math.abs(window.expiresAt.toMillis() - (started + songRequestBurstWindowMs)) < 5_000);

  const limited = await requests.submit(event.id, uid, input({ trackId: tracks[5], name: "Sam" }));
  assert.equal(limited.status, "burst_limited");
  assert.ok(limited.retryAfter > 590 && limited.retryAfter <= 600, String(limited.retryAfter));
  assert.equal(await requestCount(event), songRequestBurstLimit);
  assert.equal(lookups.length, songRequestBurstLimit, "a limited browser does not reach Spotify");

  // A repeat of an accepted request is still answered and does not count.
  assert.equal((await requests.submit(event.id, uid, input({ trackId: tracks[0], name: "Sam" }))).status, "existing");
  assert.equal((await burstDoc(event, `session-${uid}`).get()).get("count"), songRequestBurstLimit);
});

test("repeats and refused requests do not use the burst window", async (t) => {
  const { event } = await createEvent(t);
  const uid = `guest-${randomUUID()}`;
  await addMember(event, uid);
  const { requests } = spotify({
    lookup: (id) => id === tracks[7]
      ? globalThis.Response.json({ error: { status: 404 } }, { status: 404 })
      : globalThis.Response.json(catalogTrack(id)),
  });

  assert.equal((await requests.submit(event.id, uid, input({ trackId: tracks[0], name: "Sam" }))).status, "created");
  for (let index = 0; index < 3; index++) {
    assert.equal((await requests.submit(event.id, uid, input({ trackId: tracks[0], name: "Sam" }))).status, "existing");
  }
  assert.equal((await requests.submit(event.id, uid, input({ trackId: tracks[7], name: "Sam" }))).status, "track_unavailable");
  await event.update({ songRequestsClosedAt: Timestamp.now() });
  assert.equal((await requests.submit(event.id, uid, input({ trackId: tracks[1], name: "Sam" }))).status, "song_requests_closed");
  assert.equal((await burstDoc(event, `session-${uid}`).get()).get("count"), 1);
});

test("an expired window starts over", async (t) => {
  const { event } = await createEvent(t);
  const uid = `guest-${randomUUID()}`;
  await addMember(event, uid);
  const { requests } = spotify();
  const browser = burstDoc(event, `session-${uid}`);

  await browser.set({ count: songRequestBurstLimit, expiresAt: Timestamp.fromMillis(Date.now() + 30_000) });
  const limited = await requests.submit(event.id, uid, input({ trackId: tracks[0], name: "Sam" }));
  assert.equal(limited.status, "burst_limited");
  assert.ok(limited.retryAfter >= 28 && limited.retryAfter <= 30, String(limited.retryAfter));

  await browser.set({ count: songRequestBurstLimit, expiresAt: Timestamp.fromMillis(Date.now() - 1) });
  const before = Date.now();
  assert.equal((await requests.submit(event.id, uid, input({ trackId: tracks[0], name: "Sam" }))).status, "created");
  const window = (await browser.get()).data();
  assert.equal(window.count, 1);
  assert.ok(window.expiresAt.toMillis() >= before + songRequestBurstWindowMs);
});

test("concurrent new requests cannot pass the burst limit", async (t) => {
  const { event } = await createEvent(t);
  const uid = `guest-${randomUUID()}`;
  await addMember(event, uid);
  await burstDoc(event, `session-${uid}`).set({ count: 3, expiresAt: Timestamp.fromMillis(Date.now() + 300_000) });
  const { requests } = spotify();

  const results = await Promise.all(tracks.slice(0, 6).map((id) => requests.submit(event.id, uid, input({ trackId: id, name: "Sam" }))));
  const statuses = results.map(({ status }) => status);
  assert.equal(statuses.filter((status) => status === "created").length, 2, statuses.join());
  assert.equal(statuses.filter((status) => status === "burst_limited").length, 4, statuses.join());
  assert.equal(await requestCount(event), 2);
  assert.equal((await burstDoc(event, `session-${uid}`).get()).get("count"), songRequestBurstLimit);
});

test("each browser and each event has its own window", async (t) => {
  const [{ event }, { event: otherEvent }] = await Promise.all([createEvent(t), createEvent(t)]);
  const uid = `guest-${randomUUID()}`;
  await Promise.all([addMember(event, uid), addMember(otherEvent, uid)]);
  const { requests } = spotify();
  await burstDoc(event, "laptop").set({ count: songRequestBurstLimit, expiresAt: Timestamp.fromMillis(Date.now() + 300_000) });

  assert.equal((await requests.submit(event.id, uid, input({ trackId: tracks[0], name: "Sam" }), "laptop")).status,
    "burst_limited");
  // Another browser signed in to the same account has its own limit.
  assert.equal((await requests.submit(event.id, uid, input({ trackId: tracks[0], name: "Sam" }), "phone")).status, "created");
  // A request made from one browser is a repeat from any other browser of the same account.
  assert.equal((await requests.submit(event.id, uid, input({ trackId: tracks[0], name: "Sam" }), "laptop")).status, "existing");
  // The same browser's limit on one event does not affect another event.
  assert.equal((await requests.submit(otherEvent.id, uid, input({ trackId: tracks[0], name: "Sam" }), "laptop")).status,
    "created");
  assert.equal((await burstDoc(event, "phone").get()).get("count"), 1);
  assert.equal((await burstDoc(otherEvent, "laptop").get()).get("count"), 1);
  assert.equal((await burstDoc(event, "laptop").get()).get("count"), songRequestBurstLimit);
});

/** Saves `count` requests for a guest directly, each for its own track. */
async function fillRequests(event, uid, count) {
  const batch = db.batch();
  for (let index = 0; index < count; index++) {
    const id = `F${String(index).padStart(3, "0")}${"B".repeat(18)}`;
    batch.create(requestDoc(event, uid, id), {
      uid, participantId: eventAccountKey(uid), trackId: id, name: "Sam", createdAt: Timestamp.now(),
      track: { id, name: `Song ${index}`, artists: ["First artist"], album: "Album", durationMs: 200_000 },
    });
  }
  await batch.commit();
}

const savedCount = async (event, uid) => (
  (await event.collection("participants").doc(eventAccountKey(uid)).get()).get("songRequestCount")
);

test("a guest at the event limit can repeat requests but not add new ones", async (t) => {
  const { event, ownerUid } = await createEvent(t);
  const [uid, other] = [`guest-${randomUUID()}`, `guest-${randomUUID()}`];
  await Promise.all([addMember(event, uid), addMember(event, other), fillRequests(event, uid, songRequestGuestLimit - 2)]);
  // Spotify answers a request for tracks[1] with its playable copy.
  const { requests } = spotify({
    lookup: (id) => globalThis.Response.json(id === tracks[1]
      ? catalogTrack(relinkedId, { linked_from: { id } })
      : catalogTrack(id)),
  });
  const submit = (id, account = uid) => requests.submit(event.id, account, input({ trackId: id, name: "Sam" }));

  assert.equal((await submit(tracks[0])).status, "created");
  assert.equal((await submit(tracks[1])).status, "created");
  assert.equal(await requestCount(event), songRequestGuestLimit);

  assert.deepEqual(await submit(tracks[2]), { status: "guest_limit_reached" });
  assert.equal(await requestCount(event), songRequestGuestLimit);
  assert.equal((await burstDoc(event, `session-${uid}`).get()).get("count"), 2, "a refusal uses no burst");

  assert.equal((await submit(tracks[0])).status, "existing");
  assert.equal((await submit(tracks[1])).status, "existing", "a relinked repeat is still recognized");
  assert.equal((await submit(tracks[2], other)).status, "created", "other guests have their own limit");

  assert.equal(await savedCount(event, uid), songRequestGuestLimit);
  const host = new HostSongRequests(db);
  const id = requestDoc(event, uid, tracks[0]).id;
  const { version } = (await host.list(event.id, ownerUid)).requests.find((request) => request.id === id);
  // Removing the same request twice frees only one place.
  assert.equal(await host.remove(event.id, ownerUid, id, version), "removed");
  assert.equal(await host.remove(event.id, ownerUid, id, version), "removed");
  assert.equal(await savedCount(event, uid), songRequestGuestLimit - 1);
  assert.equal((await submit(tracks[2])).status, "created", "a removed request frees its place");
  assert.deepEqual(await submit(tracks[3]), { status: "guest_limit_reached" });
});

test("a host removal while an uncounted guest's submission is in progress keeps their count right", async (t) => {
  const { event, ownerUid } = await createEvent(t);
  const uid = `guest-${randomUUID()}`;
  await Promise.all([addMember(event, uid), fillRequests(event, uid, 3)]);
  const host = new HostSongRequests(db);
  const [{ id, version }] = (await host.list(event.id, ownerUid)).requests;
  // A submission checks access, looks for a repeat, counts the guest's three requests, then stores the new one.
  const storing = 3;
  let seen = 0;
  const firestore = new Proxy(db, {
    get(target, key) {
      if (key === "runTransaction") {
        return async (update, options) => {
          if ((seen += 1) === storing) assert.equal(await host.remove(event.id, ownerUid, id, version), "removed");
          return db.runTransaction(update, options);
        };
      }
      const value = Reflect.get(target, key, target);
      return typeof value === "function" ? value.bind(target) : value;
    },
  });
  const { requests } = spotify({ firestore });
  assert.equal((await requests.submit(event.id, uid, input({ trackId, name: "Sam" }))).status, "created");
  assert.equal(seen, storing);
  assert.equal(await requestCount(event), 3);
  assert.equal(await savedCount(event, uid), 3);
});

for (const [name, details] of [["a counted guest", { songRequestCount: songRequestGuestLimit - 2 }], ["a guest without a count", {}]]) {
  test(`simultaneous submissions from ${name} cannot pass the event limit`, async (t) => {
    const { event } = await createEvent(t);
    const uid = `guest-${randomUUID()}`;
    await Promise.all([addMember(event, uid, details), fillRequests(event, uid, songRequestGuestLimit - 2)]);
    const { requests } = spotify();

    // Each from its own browser, so the per-browser limit doesn't apply.
    const results = await Promise.all(tracks.slice(0, 5).map((id, index) => (
      requests.submit(event.id, uid, input({ trackId: id, name: "Sam" }), `browser-${index}`)
    )));
    const statuses = results.map(({ status }) => status).sort();
    assert.deepEqual(statuses, ["created", "created", ...Array(3).fill("guest_limit_reached")]);
    assert.equal(await requestCount(event), songRequestGuestLimit);
    assert.equal(await savedCount(event, uid), songRequestGuestLimit);
  });
}

test("the request route answers a limited browser with its own 429 message", async (t) => {
  const [host, guest] = await Promise.all([signIn(), signIn()]);
  const { event } = await createEvent(t, host.uid);
  await addMember(event, guest.uid);
  // A second sign-in to the same account, as from another browser.
  const session = await fetch(`${appOrigin}/api/session`, {
    method: "POST",
    headers: { origin: appOrigin, "content-type": "application/json" },
    body: JSON.stringify({ idToken: guest.idToken }),
  });
  assert.equal(session.status, 204);
  const otherBrowser = { cookie: session.headers.get("set-cookie").split(";")[0] };
  const sessionKey = (account) => createHash("sha256").update(account.cookie.slice(account.cookie.indexOf("=") + 1)).digest("hex");
  assert.notEqual(sessionKey(otherBrowser), sessionKey(guest));
  await burstDoc(event, sessionKey(guest)).set({
    count: songRequestBurstLimit, expiresAt: Timestamp.fromMillis(Date.now() + 125_000),
  });

  const limited = await post(event.id, guest, { trackId, name: "Sam" });
  const body = await expectJson(limited, 429, "rate_limited");
  const retryAfter = Number(limited.headers.get("retry-after"));
  assert.ok(retryAfter >= 123 && retryAfter <= 125, String(retryAfter));
  assert.equal(body.message, "You’ve sent several song requests from this browser. Try again in 3 minutes.");
  assert.equal((await attempts(event, guest.uid).get()).get("count"), 1);

  // The other browser is not limited, so it reaches the Spotify lookup.
  await expectJson(await post(event.id, otherBrowser, { trackId, name: "Sam" }), 503, "spotify_unavailable");
  assert.equal(await requestCount(event), 0);
});

function send(path, account, method, body) {
  return fetch(appOrigin + path, {
    method,
    headers: { origin: appOrigin, cookie: account.cookie, ...(body && { "content-type": "application/json" }) },
    body: body && JSON.stringify(body),
  });
}

const cancelRsvp = (event, guest) => send(`/api/events/${event.id}/rsvp`, guest, "DELETE");
const removeGuest = (event, host, guest) =>
  send(`/api/host/events/${event.id}/guests/${eventAccountKey(guest.uid)}`, host, "DELETE");
const changeCapacity = (event, host, capacity, guests) => send(`/api/host/events/${event.id}/capacity`, host, "PATCH", {
  capacity, removeParticipantIds: guests.map(({ uid }) => eventAccountKey(uid)),
});
const requestIds = async (event) => (await event.collection("songRequests").get()).docs.map(({ id }) => id).sort();
const requestIdsFor = (...pairs) => pairs.map(([{ uid }, id]) => `${eventAccountKey(uid)}_${id}`).sort();

/**
 * A Firestore client that runs `pause` once, in the `nth` song request transaction, after that transaction
 * has read the guest. Song request transactions are the ones that read a `songRequests` document.
 */
function pauseAfterRead(guestRef, nth, pause) {
  let seen = 0;
  const wrap = (target, overrides) => new Proxy(target, {
    get(object, key) {
      if (key in overrides) return overrides[key];
      const value = Reflect.get(object, key, object);
      return typeof value === "function" ? value.bind(object) : value;
    },
  });
  return wrap(db, {
    runTransaction: (update, options) => db.runTransaction((transaction) => update(wrap(transaction, {
      async getAll(...refs) {
        const snapshots = await transaction.getAll(...refs);
        const recordsRequest = refs.some(({ parent }) => parent.id === "songRequests");
        if (recordsRequest && refs.some(({ path }) => path === guestRef.path) && (seen += 1) === nth) await pause();
        return snapshots;
      },
    })), options),
  });
}

/** The two ways to end one guest's attendance, with the membership status each leaves. */
const endings = [
  { name: "cancellation", status: 204, membership: "canceled", end: (event, host, guest) => cancelRsvp(event, guest) },
  { name: "host removal", status: 200, membership: "removed", end: removeGuest },
];

async function submitAs(requests, event, { uid }, id = trackId) {
  const result = await requests.submit(event.id, uid, input({ trackId: id, name: "Sam" }));
  assert.equal(result.status, "created");
}

async function rejoinByInvite(event, guest) {
  const token = randomBytes(32).toString("base64url");
  await db.collection("eventInvites").doc(token).create({
    eventId: event.id,
    slug: "guest-link",
    createdAt: Timestamp.now(),
    expiresAt: Timestamp.fromMillis(Date.now() + 60_000),
    expirationMode: "manual",
    disabledAt: null,
  });
  const redeemed = await send("/api/invites/redeem", guest, "POST", { invite: `guest-link-${token}` });
  assert.equal(redeemed.status, 200, await redeemed.clone().text());
  const rsvp = await send(`/api/events/${event.id}/rsvp`, guest, "POST");
  assert.deepEqual(await rsvp.json(), { rsvpStatus: "confirmed" });
}

for (const { name, status, membership, end } of endings) {
  test(`${name} deletes only the departing guest's requests for that event`, async (t) => {
    const [host, guest, other] = await Promise.all([signIn(), signIn(), signIn()]);
    const linked = {
      spotifyPlaylist: { id: "playlist", name: "Playlist", accountId: "account" },
      spotifyTracklist: { revision: randomUUID(), partCount: 1 },
    };
    const [{ event }, { event: elsewhere }] = await Promise.all([
      createEvent(t, host.uid, linked), createEvent(t, host.uid),
    ]);
    const tracklist = event.collection("tracklistParts").doc("0");
    const synced = { data: gzipSync(JSON.stringify([{ id: trackId, name: "Song 4uLU", artists: ["First artist"] }])) };
    const [guestRef] = await Promise.all([
      addMember(event, guest.uid), addMember(event, other.uid), addMember(elsewhere, guest.uid), tracklist.create(synced),
    ]);
    const { requests } = spotify();
    await submitAs(requests, event, guest);
    await submitAs(requests, event, guest, otherTrackId);
    await submitAs(requests, event, other);
    await submitAs(requests, elsewhere, guest);
    const eventBefore = (await event.get()).data();
    const hosts = new HostSongRequests(db);
    const before = await hosts.review(event.id, host.uid);
    assert.equal(before.status, "ready");
    assert.deepEqual(before.tracks.map(({ track, requestCount }) => [track.id, requestCount]), [[otherTrackId, 1]]);

    assert.equal((await end(event, host, guest)).status, status);
    assert.equal((await guestRef.get()).get("membershipStatus"), membership);
    const kept = requestIdsFor([other, trackId]);
    assert.deepEqual(await requestIds(event), kept);
    assert.deepEqual(await requestIds(elsewhere), requestIdsFor([guest, trackId]));
    // The track only the departing guest asked for leaves the owner's list.
    const { requests: listed } = await hosts.list(event.id, host.uid);
    assert.deepEqual(listed.map(({ id }) => id), kept);
    const after = await hosts.review(event.id, host.uid);
    assert.equal(after.status, "ready");
    assert.deepEqual(after.tracks, []);
    assert.deepEqual(after.linked.map(({ track, requestCount }) => [track.id, requestCount]), [[trackId, 1]]);
    assert.equal(after.linked[0].submissions[0].id, kept[0]);
    // Tracks already on the linked playlist stay, whatever their request count.
    assert.deepEqual((await tracklist.get()).data(), synced);
    assert.deepEqual((await event.get()).data(), eventBefore);

    assert.equal((await end(event, host, guest)).status, status, "a repeat is harmless");
    assert.deepEqual(await requestIds(event), kept);
  });

  test(`a guest who rejoins after ${name} starts with no requests and keeps the browser limit`, async (t) => {
    const [host, guest] = await Promise.all([signIn(), signIn()]);
    const { event } = await createEvent(t, host.uid);
    const guestRef = await addMember(event, guest.uid);
    const { requests } = spotify();
    await submitAs(requests, event, guest);
    const burst = event.collection("songRequestBursts").doc(songRequestBurstKey(`session-${guest.uid}`));
    const burstBefore = (await burst.get()).data();

    assert.equal((await end(event, host, guest)).status, status);
    assert.deepEqual((await burst.get()).data(), burstBefore);
    assert.equal(await savedCount(event, guest.uid), undefined);
    const { blockedAt } = (await guestRef.get()).data();
    if (blockedAt) {
      const path = `/api/host/events/${event.id}/blocks/${guestRef.id}`;
      const cleared = await send(`${path}?blockedAt=${encodeURIComponent(blockedAt.toDate().toISOString())}`, host, "DELETE");
      assert.equal(cleared.status, 204);
    }
    await rejoinByInvite(event, guest);
    assert.deepEqual(await requestIds(event), []);

    await submitAs(requests, event, guest);
    assert.deepEqual(await requestIds(event), requestIdsFor([guest, trackId]));
    assert.equal((await burst.get()).get("count"), burstBefore.count + 1);
    assert.equal(await savedCount(event, guest.uid), 1);
  });

  test(`${name} while a submission waits on Spotify stops that submission`, async (t) => {
    const [host, guest] = await Promise.all([signIn(), signIn()]);
    const { event } = await createEvent(t, host.uid);
    await addMember(event, guest.uid);
    await submitAs(spotify().requests, event, guest, otherTrackId);
    const { lookups, requests } = spotify({
      beforeLookup: async () => assert.equal((await end(event, host, guest)).status, status),
    });
    assert.deepEqual(await requests.submit(event.id, guest.uid, input({ trackId, name: "Sam" })),
      { status: "event_unavailable" });
    assert.deepEqual(lookups, [trackId]);
    assert.deepEqual(await requestIds(event), []);
  });

  test(`${name} during a submission's write transaction leaves no request`, async (t) => {
    const [host, guest] = await Promise.all([signIn(), signIn()]);
    const { event } = await createEvent(t, host.uid);
    const guestRef = await addMember(event, guest.uid);
    let ended;
    // The write transaction has read the confirmed RSVP when the ending starts. The pause lets the ending
    // run its own reads before the submission goes on to store the request.
    const pausing = pauseAfterRead(guestRef, 2, async () => {
      ended = end(event, host, guest);
      await setTimeout(500);
    });
    await spotify({ firestore: pausing }).requests.submit(event.id, guest.uid, input({ trackId, name: "Sam" }));
    assert.equal((await ended).status, status);
    assert.equal((await guestRef.get()).get("membershipStatus"), membership);
    assert.deepEqual(await requestIds(event), []);
  });
}

test("a submission stored after an ending reads the guest's requests is still deleted or refused", async (t) => {
  const { event } = await createEvent(t);
  const uid = `guest-${randomUUID()}`;
  const guestRef = await addMember(event, uid);
  let submission;
  await runFirestoreWriteTransaction(db, async (transaction) => {
    await transaction.get(guestRef);
    const ending = await EndingAttendance.read(transaction, guestRef);
    submission ??= spotify().requests.submit(event.id, uid, input({ trackId, name: "Sam" }));
    await setTimeout(500);
    ending.cancel(transaction);
  });
  assert.match((await submission).status, /^(created|event_unavailable)$/);
  assert.equal((await guestRef.get()).get("membershipStatus"), "canceled");
  assert.deepEqual(await requestIds(event), []);
});

test("a capacity change deletes every removed guest's requests, and a rejected one deletes none", async (t) => {
  const [host, ...guests] = await Promise.all(Array.from({ length: 5 }, () => signIn()));
  const [first, second, staying, waiting] = guests;
  const { event } = await createEvent(t, host.uid, { capacity: 3 });
  await Promise.all([first, second, staying].map(({ uid }) => addMember(event, uid)));
  await addMember(event, waiting.uid, { rsvpStatus: "waitlisted", waitlistPosition: 1 });
  const { requests } = spotify();
  for (const guest of [first, second, staying]) await submitAs(requests, event, guest);
  await submitAs(requests, event, first, otherTrackId);
  const before = await requestIds(event);
  assert.equal(before.length, 4);

  const insufficient = await changeCapacity(event, host, 1, [first]);
  assert.equal(insufficient.status, 409);
  assert.equal((await insufficient.json()).code, "insufficient_selection");
  const stale = await changeCapacity(event, host, 1, [first, waiting]);
  assert.equal(stale.status, 409);
  assert.equal((await stale.json()).code, "stale_selection");
  assert.deepEqual(await requestIds(event), before);

  const changed = await changeCapacity(event, host, 1, [first, second]);
  assert.deepEqual(await changed.json(), { capacity: 1, promotedCount: 0, removedCount: 2 });
  assert.deepEqual(await requestIds(event), requestIdsFor([staying, trackId]));

  // A removal that also promotes a waiting guest deletes the requests in the same transaction.
  assert.deepEqual(await (await removeGuest(event, host, staying)).json(), { removed: true, promotedCount: 1 });
  assert.deepEqual(await requestIds(event), []);
});

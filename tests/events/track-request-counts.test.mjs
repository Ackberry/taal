import assert from "node:assert/strict";
import { randomUUID } from "node:crypto";
import process from "node:process";
import test from "node:test";
import { FieldValue, getFirestore, Timestamp } from "firebase-admin/firestore";
import { eventAccountKey } from "../../src/lib/events/event-participant.ts";
import { encodeTracklist } from "../../src/lib/events/event-tracklist.ts";
import { GuestSongRequests } from "../../src/lib/events/guest-song-requests.ts";
import { parseSongRequestInput } from "../../src/lib/events/song-request-input.ts";
import { groupRequestsBySong, splitByTracklist, TrackRequestCounts } from "../../src/lib/events/track-request-counts.ts";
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
const thirdTrackId = "3n3Ppam7vgaVa1iaRUc9Lp";
const counts = new TrackRequestCounts(db);

async function createEvent(t, ownerUid = `host-${randomUUID()}`) {
  const event = db.collection("events").doc(`test-${randomUUID()}`);
  t.after(() => db.recursiveDelete(event));
  await event.create({ ownerUid, name: "Request count event", startAt: null, listed: false });
  return { event, ownerUid };
}

async function addMember(event, uid) {
  await event.collection("participants").doc(eventAccountKey(uid)).create({
    uid, membershipStatus: "active", blockedAt: null, rsvpStatus: "confirmed", waitlistPosition: null,
    joinedAt: Timestamp.now(),
  });
}

function catalogTrack(id) {
  return {
    type: "track", id, name: `Song ${id.slice(0, 4)}`, artists: [{ name: "Sample artist" }],
    album: { name: "Album", images: [] }, duration_ms: 200_000,
  };
}

/** Fake Spotify that answers token requests and track lookups and records every call. */
function spotify() {
  const calls = [];
  const send = async (url, init) => {
    calls.push({ method: init?.method ?? "GET", url: String(url) });
    if (url.origin === "https://accounts.spotify.com") {
      return globalThis.Response.json({ access_token: "app-token", token_type: "Bearer", expires_in: 3600 });
    }
    return globalThis.Response.json(catalogTrack(url.pathname.split("/").at(-1)));
  };
  const service = new GuestSongRequests(credentials, db, new SpotifyAppTokens(send), send);
  return {
    calls,
    submit: (eventId, uid, id, sessionKey = `session-${uid}`) =>
      service.submit(eventId, { uid, sessionKey }, parseSongRequestInput({ trackId: id, name: "Sam" })),
  };
}

/** Stores a synced tracklist the way a playlist sync does. */
async function syncTracklist(event, ids) {
  const parts = encodeTracklist(ids.map((id) => ({ id, name: `Song ${id.slice(0, 4)}`, artists: ["Sample artist"] })));
  const previous = (await event.get()).get("spotifyTracklist")?.partCount ?? 0;
  const batch = db.batch();
  parts.forEach((data, index) => batch.set(event.collection("tracklistParts").doc(String(index)), { data }));
  for (let index = parts.length; index < previous; index++) batch.delete(event.collection("tracklistParts").doc(String(index)));
  batch.update(event, { spotifyTracklist: { revision: randomUUID(), partCount: parts.length } });
  await batch.commit();
}

/** Writes a request directly, in the shape stored before counting existed. */
function legacyRequest(event, participantId, id, createdAt, writer = null) {
  const ref = event.collection("songRequests").doc(`${participantId}_${id}`);
  const create = (data) => writer ? writer.create(ref, data) : ref.create(data);
  return create({
    uid: `uid-${participantId}`, participantId, trackId: id,
    track: { id, name: `Song ${id.slice(0, 4)}`, artists: ["Sample artist"], album: null, imageUrl: null,
      durationMs: null, url: `https://open.spotify.com/track/${id}` },
    name: "Earlier guest", createdAt,
  });
}

test("two accounts give one row with two requests, and concurrent retries keep it at two", async (t) => {
  const { event, ownerUid } = await createEvent(t);
  const [first, second] = [`guest-${randomUUID()}`, `guest-${randomUUID()}`];
  await Promise.all([addMember(event, first), addMember(event, second)]);
  const { submit } = spotify();

  // Each account retries in parallel, from the same and from another browser session.
  const results = await Promise.all([first, second].flatMap((uid) => [
    submit(event.id, uid, trackId), submit(event.id, uid, trackId), submit(event.id, uid, trackId, `other-${uid}`),
  ]));
  assert.equal(results.filter(({ status }) => status === "created").length, 2, JSON.stringify(results));
  for (const uid of [first, second]) await submit(event.id, uid, trackId);

  const result = await counts.read(event.id, ownerUid);
  assert.equal(result.review.length, 1);
  assert.deepEqual(Object.keys(result.review[0]).sort(), ["firstRequestedAt", "requestCount", "track", "trackId"]);
  assert.equal(result.review[0].trackId, trackId);
  assert.equal(result.review[0].requestCount, 2);
  assert.equal(result.review[0].track.id, trackId);
  assert.deepEqual(result.onPlaylist, []);
  assert.equal(result.tracklistSynced, false);
  assert.equal(result.totalRequests, 2);
  assert.doesNotMatch(JSON.stringify(result), /\bSam\b|guest-|"name":"Sam"/);
});

test("a track on the linked playlist gains a count without a review row or a Spotify write", async (t) => {
  const { event, ownerUid } = await createEvent(t);
  await syncTracklist(event, [otherTrackId, trackId]);
  const guests = [`guest-${randomUUID()}`, `guest-${randomUUID()}`, `guest-${randomUUID()}`];
  await Promise.all(guests.map((uid) => addMember(event, uid)));
  const { submit, calls } = spotify();

  for (const uid of guests) assert.equal((await submit(event.id, uid, trackId)).status, "created");
  assert.equal((await submit(event.id, guests[0], thirdTrackId)).status, "created");

  const result = await counts.read(event.id, ownerUid);
  assert.deepEqual(result.onPlaylist, [{ trackId, requestCount: 3 }]);
  assert.deepEqual(result.review.map(({ trackId: id, requestCount }) => [id, requestCount]), [[thirdTrackId, 1]]);
  assert.equal(result.tracklistSynced, true);
  assert.equal(result.totalRequests, 4);
  // Guests' requests only look tracks up. Nothing is added to a playlist.
  assert.ok(calls.every(({ method, url }) => method === "GET" || url.startsWith("https://accounts.spotify.com")),
    JSON.stringify(calls));
  assert.equal(calls.some(({ url }) => url.includes("/playlists/")), false);
});

test("the same track at another event counts independently", async (t) => {
  const { event, ownerUid } = await createEvent(t);
  const { event: otherEvent, ownerUid: otherOwner } = await createEvent(t);
  const [shared, onlyHere] = [`guest-${randomUUID()}`, `guest-${randomUUID()}`];
  await Promise.all([addMember(event, shared), addMember(event, onlyHere), addMember(otherEvent, shared)]);
  const { submit } = spotify();

  await Promise.all([submit(event.id, shared, trackId), submit(event.id, onlyHere, trackId), submit(otherEvent.id, shared, trackId)]);
  assert.equal((await counts.read(event.id, ownerUid)).review[0].requestCount, 2);
  assert.equal((await counts.read(otherEvent.id, otherOwner)).review[0].requestCount, 1);
});

test("counts follow tracks moving on or off the playlist and a newly linked playlist", async (t) => {
  const { event, ownerUid } = await createEvent(t);
  const base = Date.now() - 60_000;
  await legacyRequest(event, "a".repeat(64), trackId, Timestamp.fromMillis(base));
  await legacyRequest(event, "b".repeat(64), trackId, Timestamp.fromMillis(base + 1_000));
  await legacyRequest(event, "c".repeat(64), otherTrackId, Timestamp.fromMillis(base + 2_000));
  const shape = async () => {
    const { review, onPlaylist, tracklistSynced } = await counts.read(event.id, ownerUid);
    return { review: review.map(({ trackId: id, requestCount }) => [id, requestCount]), onPlaylist, tracklistSynced };
  };

  assert.deepEqual(await shape(), { review: [[trackId, 2], [otherTrackId, 1]], onPlaylist: [], tracklistSynced: false });

  await syncTracklist(event, [trackId]);
  assert.deepEqual(await shape(), {
    review: [[otherTrackId, 1]], onPlaylist: [{ trackId, requestCount: 2 }], tracklistSynced: true,
  });

  // The host removed the track from the playlist in Spotify and added the other one.
  await syncTracklist(event, [otherTrackId, thirdTrackId]);
  assert.deepEqual(await shape(), {
    review: [[trackId, 2]], onPlaylist: [{ trackId: otherTrackId, requestCount: 1 }], tracklistSynced: true,
  });

  // Linking a different playlist clears the tracklist until it syncs, as the playlist route does.
  await event.update({ spotifyTracklist: FieldValue.delete() });
  assert.deepEqual(await shape(), { review: [[trackId, 2], [otherTrackId, 1]], onPlaylist: [], tracklistSynced: false });
  await syncTracklist(event, [trackId, otherTrackId]);
  assert.deepEqual(await shape(), {
    review: [],
    onPlaylist: [{ trackId, requestCount: 2 }, { trackId: otherTrackId, requestCount: 1 }],
    tracklistSynced: true,
  });
});

test("requests made before counting count fully, past the owner list's limit", async (t) => {
  const { event, ownerUid } = await createEvent(t);
  const base = Date.now() - 3_600_000;
  const writer = db.bulkWriter();
  for (let index = 0; index < 520; index++) {
    const participantId = index.toString(16).padStart(64, "0");
    void legacyRequest(event, participantId, index < 510 ? trackId : otherTrackId, Timestamp.fromMillis(base + index), writer);
  }
  await writer.close();
  // A duplicated record for one account and track still counts once.
  await event.collection("songRequests").doc("duplicate").create({
    uid: "uid-dup", participantId: "0".repeat(64), trackId, track: { id: trackId, name: "Song", artists: [] },
    name: "Earlier guest", createdAt: Timestamp.fromMillis(base - 1),
  });

  const result = await counts.read(event.id, ownerUid);
  assert.deepEqual(result.review.map(({ trackId: id, requestCount }) => [id, requestCount]), [[trackId, 510], [otherTrackId, 10]]);
  assert.equal(result.review[0].firstRequestedAt, new Date(base - 1).toISOString());
  assert.equal(result.totalRequests, 521);
});

test("only the event owner can read counts", async (t) => {
  const { event, ownerUid } = await createEvent(t);
  const guest = `guest-${randomUUID()}`;
  await addMember(event, guest);
  await spotify().submit(event.id, guest, trackId);

  assert.equal(await counts.read(event.id, guest), null);
  assert.equal(await counts.read(event.id, `host-${randomUUID()}`), null);
  assert.equal(await counts.read(`test-${randomUUID()}`, ownerUid), null);
  assert.equal(await counts.read("Bad_ID", ownerUid), null);
  assert.equal((await counts.read(event.id, ownerUid)).review[0].requestCount, 1);
});

test("the count route answers only the signed-in owner and never includes names", async (t) => {
  const [host, guest] = await Promise.all([signIn(), signIn()]);
  const { event } = await createEvent(t, host.uid);
  await legacyRequest(event, "d".repeat(64), trackId, Timestamp.now());
  const read = (account, eventId = event.id) => fetch(`${appOrigin}/api/host/events/${eventId}/track-requests`, {
    headers: account ? { cookie: account.cookie } : {},
  });
  const expectJson = async (response, status) => {
    const text = await response.text();
    assert.equal(response.status, status, text);
    assert.equal(response.headers.get("cache-control"), "private, no-store");
    return JSON.parse(text);
  };

  assert.equal((await expectJson(await read(null), 401)).code, "sign_in_required");
  assert.equal((await expectJson(await read(guest), 404)).code, "event_unavailable");
  assert.equal((await expectJson(await read(host, "Bad_ID"), 404)).code, "event_unavailable");

  const body = await expectJson(await read(host), 200);
  assert.deepEqual(Object.keys(body).sort(), ["onPlaylist", "review", "totalRequests", "tracklistSynced"]);
  assert.equal(body.review[0].requestCount, 1);
  assert.doesNotMatch(JSON.stringify(body), /Earlier guest|uid-|participantId/);
});

/** Fake Spotify that relinks `from` to `to`, as a market lookup does for a replaced copy. */
function relinkingSpotify(from, to) {
  const send = async (url) => {
    if (url.origin === "https://accounts.spotify.com") {
      return globalThis.Response.json({ access_token: "app-token", token_type: "Bearer", expires_in: 3600 });
    }
    const id = url.pathname.split("/").at(-1);
    return globalThis.Response.json(id === from ? { ...catalogTrack(to), linked_from: { id: from } } : catalogTrack(id));
  };
  const service = new GuestSongRequests(credentials, db, new SpotifyAppTokens(send), send);
  return (eventId, uid, id) => service.submit(eventId, { uid, sessionKey: `session-${uid}` }, parseSongRequestInput({ trackId: id, name: "Sam" }));
}

const rows = (list) => list.map(({ trackId: id, requestCount }) => [id, requestCount]);

test("many accounts retrying in parallel across two tracks give exact counts", async (t) => {
  const { event, ownerUid } = await createEvent(t);
  const guests = Array.from({ length: 8 }, () => `guest-${randomUUID()}`);
  await Promise.all(guests.map((uid) => addMember(event, uid)));
  const { submit } = spotify();

  const results = await Promise.all(guests.flatMap((uid, index) => {
    const tracks = index < 5 ? [trackId] : [trackId, otherTrackId];
    return tracks.flatMap((id) => [submit(event.id, uid, id), submit(event.id, uid, id, `again-${uid}`)]);
  }));
  for (const { status } of results) assert.ok(["created", "existing"].includes(status), status);
  assert.equal(results.filter(({ status }) => status === "created").length, 11);

  const result = await counts.read(event.id, ownerUid);
  assert.deepEqual(rows(result.review), [[trackId, 8], [otherTrackId, 3]]);
  assert.equal(result.totalRequests, 11);
});

test("the same track at two events of one owner keeps separate counts and playlist splits", async (t) => {
  const ownerUid = `host-${randomUUID()}`;
  const { event: first } = await createEvent(t, ownerUid);
  const { event: second } = await createEvent(t, ownerUid);
  const guests = [`guest-${randomUUID()}`, `guest-${randomUUID()}`];
  for (const uid of guests) await Promise.all([addMember(first, uid), addMember(second, uid)]);
  await syncTracklist(first, [trackId]);
  const { submit } = spotify();

  await Promise.all([...guests.map((uid) => submit(first.id, uid, trackId)), submit(second.id, guests[0], trackId)]);
  const atFirst = await counts.read(first.id, ownerUid);
  const atSecond = await counts.read(second.id, ownerUid);
  assert.deepEqual(atFirst.onPlaylist, [{ trackId, requestCount: 2 }]);
  assert.deepEqual(atFirst.review, []);
  assert.deepEqual(rows(atSecond.review), [[trackId, 1]]);
  assert.deepEqual(atSecond.onPlaylist, []);
  assert.equal(atSecond.tracklistSynced, false);
});

test("an empty synced tracklist, duplicate copies, and local files split as expected", async (t) => {
  const { event, ownerUid } = await createEvent(t);
  await legacyRequest(event, "a".repeat(64), trackId, Timestamp.fromMillis(Date.now() - 1_000));
  await legacyRequest(event, "b".repeat(64), trackId, Timestamp.now());

  await syncTracklist(event, []);
  let result = await counts.read(event.id, ownerUid);
  assert.equal(result.tracklistSynced, true);
  assert.deepEqual(rows(result.review), [[trackId, 2]]);

  // Older tracklists can hold the same track twice; it still gets one row and no review entry.
  await syncTracklist(event, [trackId, "spotify:local:Artist:Album:Song:180", trackId]);
  result = await counts.read(event.id, ownerUid);
  assert.deepEqual(result.onPlaylist, [{ trackId, requestCount: 2 }]);
  assert.deepEqual(result.review, []);
});

test("a deleted request drops its count on the next read", async (t) => {
  const { event, ownerUid } = await createEvent(t);
  await legacyRequest(event, "a".repeat(64), trackId, Timestamp.fromMillis(Date.now() - 1_000));
  await legacyRequest(event, "b".repeat(64), trackId, Timestamp.now());
  await event.collection("songRequests").doc(`${"a".repeat(64)}_${trackId}`).delete();
  const result = await counts.read(event.id, ownerUid);
  assert.deepEqual(rows(result.review), [[trackId, 1]]);
  assert.equal(result.review[0].firstRequestedAt.length, 24);
  assert.equal(result.totalRequests, 1);
});

test("review ties order by count, then first request time, then track ID", () => {
  const at = (ms) => Timestamp.fromMillis(ms);
  const request = (participantId, id, ms) => ({ participantId, trackId: id, track: { id }, createdAt: at(ms) });
  const counted = groupRequestsBySong([
    request("p1", "cTrack", 2_000), request("p2", "cTrack", 1_000),
    request("p1", "bTrack", 1_000), request("p2", "bTrack", 1_000),
    request("p1", "aTrack", 1_000), request("p3", "aTrack", 3_000),
    request("p1", "dTrack", 500),
    request("p1", "eTrack", 500),
  ]);
  const { review } = splitByTracklist(counted, null);
  assert.deepEqual(review.map(({ trackId: id }) => id), ["aTrack", "bTrack", "cTrack", "dTrack", "eTrack"]);
  assert.equal(review.find(({ trackId: id }) => id === "cTrack").firstRequestedAt, new Date(1_000).toISOString());
});

test("the count route refuses other hosts, invalid sessions, and other methods, and leaks no account IDs", async (t) => {
  const [host, otherHost, guest] = await Promise.all([signIn(), signIn(), signIn()]);
  const { event } = await createEvent(t, host.uid);
  await createEvent(t, otherHost.uid);
  await addMember(event, guest.uid);
  await spotify().submit(event.id, guest.uid, trackId);
  const url = `${appOrigin}/api/host/events/${event.id}/track-requests`;

  for (const cookie of ["taal_session=invalid", otherHost.cookie, guest.cookie]) {
    const response = await fetch(url, { headers: { cookie } });
    assert.ok([401, 404].includes(response.status), String(response.status));
    assert.doesNotMatch(await response.text(), new RegExp(trackId));
  }
  const missing = await fetch(`${appOrigin}/api/host/events/test-${randomUUID()}/track-requests`, { headers: { cookie: host.cookie } });
  assert.equal(missing.status, 404);
  for (const method of ["POST", "PUT", "DELETE"]) {
    const response = await fetch(url, { method, headers: { cookie: host.cookie, origin: appOrigin } });
    assert.equal(response.status, 405, method);
  }

  const text = await (await fetch(url, { headers: { cookie: host.cookie } })).text();
  assert.ok(!text.includes(guest.uid), "guest uid leaked");
  assert.ok(!text.includes(eventAccountKey(guest.uid)), "participant ID leaked");
  assert.doesNotMatch(text, /"Sam"|"uid"|participantId|"name":"Sam"/);
  const body = JSON.parse(text);
  assert.deepEqual(Object.keys(body.review[0].track).sort(), ["album", "artists", "durationMs", "id", "imageUrl", "name", "url"]);
});

const relinkedId = "1111111111111111111111";
const laterCopyId = "2222222222222222222222";

/** Fake Spotify whose relinks can change between requests, as Spotify's catalog does. */
function changingSpotify(relinks) {
  const send = async (url) => {
    if (url.origin === "https://accounts.spotify.com") {
      return globalThis.Response.json({ access_token: "app-token", token_type: "Bearer", expires_in: 3600 });
    }
    const id = url.pathname.split("/").at(-1);
    const copy = relinks.get(id);
    // track-lookup.ts still expects linked_from on a relinked answer.
    return globalThis.Response.json(copy ? { ...catalogTrack(copy), linked_from: { id } } : catalogTrack(id));
  };
  const service = new GuestSongRequests(credentials, db, new SpotifyAppTokens(send), send);
  return (eventId, uid, id) => service.submit(eventId, { uid, sessionKey: `session-${uid}` }, parseSongRequestInput({ trackId: id, name: "Sam" }));
}

test("a relinked request counts toward the original track on the playlist", async (t) => {
  const { event, ownerUid } = await createEvent(t);
  const guest = `guest-${randomUUID()}`;
  await addMember(event, guest);
  await syncTracklist(event, [trackId]);
  assert.equal((await relinkingSpotify(trackId, relinkedId)(event.id, guest, trackId)).status, "created");

  const result = await counts.read(event.id, ownerUid);
  assert.deepEqual(result.onPlaylist, [{ trackId, requestCount: 1 }]);
  assert.deepEqual(result.review, []);
});

test("guests asking for a track and its relinked copy share the original's playlist row", async (t) => {
  const { event, ownerUid } = await createEvent(t);
  const [viaOriginal, viaCopy] = [`guest-${randomUUID()}`, `guest-${randomUUID()}`];
  await Promise.all([addMember(event, viaOriginal), addMember(event, viaCopy)]);
  await syncTracklist(event, [otherTrackId, trackId]);
  const submit = changingSpotify(new Map([[trackId, relinkedId]]));

  assert.equal((await submit(event.id, viaOriginal, trackId)).status, "created");
  // This guest pasted the copy's ID, which Spotify answers unchanged.
  assert.equal((await submit(event.id, viaCopy, relinkedId)).status, "created");

  const result = await counts.read(event.id, ownerUid);
  assert.deepEqual(result.onPlaylist, [{ trackId, requestCount: 2 }]);
  assert.deepEqual(result.review, []);
  assert.equal(result.totalRequests, 2);
});

test("with both copies on the playlist, the song counts once, on the earlier copy", async (t) => {
  const { event, ownerUid } = await createEvent(t);
  const [viaOriginal, viaCopy] = [`guest-${randomUUID()}`, `guest-${randomUUID()}`];
  await Promise.all([addMember(event, viaOriginal), addMember(event, viaCopy)]);
  await syncTracklist(event, [trackId, relinkedId]);
  const submit = changingSpotify(new Map([[trackId, relinkedId]]));
  await submit(event.id, viaOriginal, trackId);
  await submit(event.id, viaCopy, relinkedId);

  let result = await counts.read(event.id, ownerUid);
  assert.deepEqual(result.onPlaylist, [{ trackId, requestCount: 2 }]);
  assert.deepEqual(result.review, []);

  // Playlist order decides the row, not which ID was stored.
  await syncTracklist(event, [relinkedId, trackId]);
  result = await counts.read(event.id, ownerUid);
  assert.deepEqual(result.onPlaylist, [{ trackId: relinkedId, requestCount: 2 }]);
});

test("groups relinked to different copies combine on one playlist row by distinct account", async (t) => {
  const { event, ownerUid } = await createEvent(t);
  const [early, late] = [`guest-${randomUUID()}`, `guest-${randomUUID()}`];
  await Promise.all([addMember(event, early), addMember(event, late)]);
  await syncTracklist(event, [trackId]);
  const relinks = new Map([[trackId, relinkedId]]);
  const submit = changingSpotify(relinks);

  assert.equal((await submit(event.id, early, trackId)).status, "created");
  // Spotify later relinks the same original to another copy.
  relinks.set(trackId, laterCopyId);
  assert.equal((await submit(event.id, late, trackId)).status, "created");
  // The early guest's repeat now finds no request under the new copy and creates one.
  assert.equal((await submit(event.id, early, trackId)).status, "created");

  const result = await counts.read(event.id, ownerUid);
  assert.equal(result.totalRequests, 3);
  assert.deepEqual(result.onPlaylist, [{ trackId, requestCount: 2 }]);
  assert.deepEqual(result.review, []);

  // Off the playlist, the song is one review row, from its earliest request.
  await syncTracklist(event, [otherTrackId]);
  const offList = await counts.read(event.id, ownerUid);
  assert.deepEqual(rows(offList.review), [[relinkedId, 2]]);
  assert.deepEqual(offList.onPlaylist, []);
});

test("requests without a requested ID match only by their own track", async (t) => {
  const { event, ownerUid } = await createEvent(t);
  await syncTracklist(event, [trackId]);
  // Saved before requested IDs were stored: the relinked copy can't be traced to the original.
  await legacyRequest(event, "a".repeat(64), relinkedId, Timestamp.now());

  const result = await counts.read(event.id, ownerUid);
  assert.deepEqual(rows(result.review), [[relinkedId, 1]]);
  assert.deepEqual(result.onPlaylist, []);
});

test("a relinked request stores the requested ID for the owner but never returns it to the guest", async (t) => {
  const { event } = await createEvent(t);
  const relinked = "1111111111111111111111";
  const [guest, direct] = [`guest-${randomUUID()}`, `guest-${randomUUID()}`];
  await Promise.all([addMember(event, guest), addMember(event, direct)]);
  const submit = relinkingSpotify(trackId, relinked);

  const created = await submit(event.id, guest, trackId);
  assert.equal(created.status, "created");
  assert.deepEqual(Object.keys(created.request).sort(), ["createdAt", "name", "track"]);
  assert.doesNotMatch(JSON.stringify(created), new RegExp(trackId));
  const saved = (await event.collection("songRequests").doc(`${eventAccountKey(guest)}_${relinked}`).get()).data();
  assert.equal(saved.trackId, relinked);
  assert.equal(saved.requestedTrackId, trackId);

  // A request that Spotify answers with the same ID stores no requested ID.
  assert.equal((await submit(event.id, direct, otherTrackId)).status, "created");
  const plain = (await event.collection("songRequests").doc(`${eventAccountKey(direct)}_${otherTrackId}`).get()).data();
  assert.equal("requestedTrackId" in plain, false);
});

test("one account's requests for two linked copies on the playlist count once", async (t) => {
  const { event, ownerUid } = await createEvent(t);
  const [guest, other] = [`guest-${randomUUID()}`, `guest-${randomUUID()}`];
  await Promise.all([addMember(event, guest), addMember(event, other)]);
  await syncTracklist(event, [laterCopyId, relinkedId]);
  const relinks = new Map([[trackId, relinkedId]]);
  const submit = changingSpotify(relinks);

  await submit(event.id, guest, trackId);
  relinks.set(trackId, laterCopyId);
  await submit(event.id, guest, trackId);
  await submit(event.id, other, relinkedId);

  const result = await counts.read(event.id, ownerUid);
  assert.equal(result.totalRequests, 3);
  // Every copy is one song, so both accounts count once, on the earliest copy in playlist order.
  assert.deepEqual(result.onPlaylist, [{ trackId: laterCopyId, requestCount: 2 }]);
  assert.deepEqual(result.review, []);
});

test("requestedTrackId never reaches the owner APIs or a guest's repeat answer", async (t) => {
  const [host, guest] = await Promise.all([signIn(), signIn()]);
  const { event } = await createEvent(t, host.uid);
  await addMember(event, guest.uid);
  await syncTracklist(event, [thirdTrackId]);
  const askedFor = "2222222222222222222222";
  const ref = event.collection("songRequests").doc(`${eventAccountKey(guest.uid)}_${otherTrackId}`);
  await ref.create({
    uid: guest.uid, participantId: eventAccountKey(guest.uid), trackId: otherTrackId, requestedTrackId: askedFor,
    track: { id: otherTrackId, name: "Copy", artists: ["Sample artist"], album: null, imageUrl: null, durationMs: null,
      url: `https://open.spotify.com/track/${otherTrackId}` },
    name: "Sam", createdAt: Timestamp.now(),
  });

  for (const path of ["track-requests", "song-requests"]) {
    const response = await fetch(`${appOrigin}/api/host/events/${event.id}/${path}`, { headers: { cookie: host.cookie } });
    assert.equal(response.status, 200, path);
    const text = await response.text();
    assert.doesNotMatch(text, /requestedTrackId|participantIds|requestedTrackIds/, path);
    assert.ok(!text.includes(askedFor), `${path} includes the requested ID`);
  }
  // A guest repeating the copy gets the saved request back, without the requested ID.
  const repeat = await fetch(`${appOrigin}/api/events/${event.id}/song-requests`, {
    method: "POST",
    headers: { origin: appOrigin, "content-type": "application/json", cookie: guest.cookie },
    body: JSON.stringify({ trackId: otherTrackId, name: "Sam" }),
  });
  assert.equal(repeat.status, 200);
  const text = await repeat.text();
  assert.doesNotMatch(text, /requestedTrackId/);
  assert.ok(!text.includes(askedFor));
});

test("a relink chain joins into one song on the playlist row of its original", async (t) => {
  const { event, ownerUid } = await createEvent(t);
  const [first, second] = [`guest-${randomUUID()}`, `guest-${randomUUID()}`];
  await Promise.all([addMember(event, first), addMember(event, second)]);
  await syncTracklist(event, [otherTrackId, trackId]);
  // Spotify relinks X to Y, and later a guest's request for Y is relinked to Z.
  const submit = changingSpotify(new Map([[trackId, relinkedId], [relinkedId, laterCopyId]]));
  assert.equal((await submit(event.id, first, trackId)).status, "created");
  assert.equal((await submit(event.id, second, relinkedId)).status, "created");

  let result = await counts.read(event.id, ownerUid);
  assert.deepEqual(result.onPlaylist, [{ trackId, requestCount: 2 }]);
  assert.deepEqual(result.review, []);

  // Off the playlist, the chain is still one song and one review row.
  await syncTracklist(event, [otherTrackId]);
  result = await counts.read(event.id, ownerUid);
  assert.deepEqual(rows(result.review), [[relinkedId, 2]]);
  assert.deepEqual(result.onPlaylist, []);
});

test("two stored copies of one song off the playlist give one review row", async (t) => {
  const { event, ownerUid } = await createEvent(t);
  const [early, late] = [`guest-${randomUUID()}`, `guest-${randomUUID()}`];
  await Promise.all([addMember(event, early), addMember(event, late)]);
  const relinks = new Map();
  const submit = changingSpotify(relinks);
  // The first request is stored under the original; after Spotify relinks it, the next under the copy.
  assert.equal((await submit(event.id, early, trackId)).status, "created");
  relinks.set(trackId, relinkedId);
  assert.equal((await submit(event.id, late, trackId)).status, "created");

  const result = await counts.read(event.id, ownerUid);
  assert.equal(result.totalRequests, 2);
  assert.deepEqual(rows(result.review), [[trackId, 2]]);
  assert.equal(result.review[0].track.id, trackId);
  assert.deepEqual(result.onPlaylist, []);
});

test("songs group by relinking with an earliest-first, track-ID tie-break", () => {
  const at = (ms) => Timestamp.fromMillis(ms);
  const request = (participantId, id, ms, requested) =>
    ({ participantId, trackId: id, ...(requested && { requestedTrackId: requested }), track: { id }, createdAt: at(ms) });
  const songs = groupRequestsBySong([
    request("p1", "yTrack", 1_000, "xTrack"),
    request("p2", "zTrack", 1_000, "yTrack"),
    request("p2", "xTrack", 2_000),
    request("p3", "other", 500),
  ]);
  const chain = songs.find(({ trackIds }) => trackIds.has("xTrack"));
  assert.deepEqual([...chain.trackIds].sort(), ["xTrack", "yTrack", "zTrack"]);
  assert.deepEqual(chain.requests.map(({ trackId: id }) => id), ["yTrack", "zTrack", "xTrack"]);
  assert.equal(songs.length, 2);

  const { review, onPlaylist } = splitByTracklist(songs, null);
  assert.deepEqual(review.map(({ trackId: id, requestCount }) => [id, requestCount]), [["yTrack", 2], ["other", 1]]);
  assert.deepEqual(onPlaylist, []);
  assert.deepEqual(splitByTracklist(songs, [{ id: "zTrack" }, { id: "xTrack" }]).onPlaylist, [{ trackId: "zTrack", requestCount: 2 }]);
});

/** Small deterministic generator so a failing case can be replayed by its seed. */
function generator(seed) {
  let state = seed >>> 0 || 1;
  return (limit) => {
    state = (Math.imul(state, 1_664_525) + 1_013_904_223) >>> 0;
    return state % limit;
  };
}

function songRequest(participantId, id, requestedTrackId, ms = 1_000) {
  return { participantId, trackId: id, ...(requestedTrackId && { requestedTrackId }),
    track: { id, name: `Song ${id}`, artists: [] }, createdAt: Timestamp.fromMillis(ms) };
}

function splitSongs(requests, playlist) {
  return splitByTracklist(groupRequestsBySong(requests), playlist.map((id) => ({ id, name: id, artists: [] })));
}

/**
 * Brute-force reading of the one-song rule, without union-find: track IDs are nodes, each request links
 * its stored and requested IDs, and songs are found by breadth-first search. A song with any ID on the
 * playlist counts on its earliest playlist ID; otherwise it is one review row from its earliest request
 * (ties by track ID). Each account counts once per song.
 */
function bruteForceSongs(requests, playlist) {
  const firstAt = new Map();
  playlist.forEach((id, index) => { if (!firstAt.has(id)) firstAt.set(id, index); });
  const neighbors = new Map();
  const node = (id) => neighbors.get(id) ?? neighbors.set(id, new Set()).get(id);
  for (const { trackId: id, requestedTrackId } of requests) {
    node(id);
    if (requestedTrackId) { node(id).add(requestedTrackId); node(requestedTrackId).add(id); }
  }
  const seen = new Set();
  const onPlaylist = [];
  const review = [];
  for (const start of neighbors.keys()) {
    if (seen.has(start)) continue;
    const ids = new Set([start]);
    const queue = [start];
    seen.add(start);
    while (queue.length) {
      for (const next of neighbors.get(queue.shift())) {
        if (!seen.has(next)) { seen.add(next); ids.add(next); queue.push(next); }
      }
    }
    const songRequests = requests.filter(({ trackId: id }) => ids.has(id));
    if (!songRequests.length) continue;
    const requestCount = new Set(songRequests.map(({ participantId }) => participantId)).size;
    const onList = [...ids].filter((id) => firstAt.has(id)).sort((a, b) => firstAt.get(a) - firstAt.get(b));
    if (onList.length) {
      onPlaylist.push({ trackId: onList[0], requestCount });
      continue;
    }
    const first = [...songRequests].sort((a, b) =>
      a.createdAt.toMillis() - b.createdAt.toMillis() || a.trackId.localeCompare(b.trackId))[0];
    review.push({ trackId: first.trackId, track: first.track, requestCount, firstRequestedAt: first.createdAt.toDate().toISOString() });
  }
  onPlaylist.sort((a, b) => firstAt.get(a.trackId) - firstAt.get(b.trackId));
  review.sort((a, b) => b.requestCount - a.requestCount || a.firstRequestedAt.localeCompare(b.firstRequestedAt) ||
    a.trackId.localeCompare(b.trackId));
  return { review, onPlaylist };
}

function shuffled(items, next) {
  const copy = [...items];
  for (let index = copy.length - 1; index > 0; index--) {
    const other = next(index + 1);
    [copy[index], copy[other]] = [copy[other], copy[index]];
  }
  return copy;
}

test("random relink patterns match the brute-force song rule in any read order", () => {
  const ids = ["A", "B", "C", "D", "E", "F", "G"];
  for (let seed = 1; seed <= 3_000; seed++) {
    const next = generator(seed);
    const accounts = Array.from({ length: 1 + next(seed % 10 === 0 ? 80 : 6) }, (_, index) => `p${index}`);
    const requests = [];
    const stored = new Set();
    for (let index = next(40); index >= 0; index--) {
      const participantId = accounts[next(accounts.length)];
      const id = ids[next(ids.length)];
      // Request documents are keyed by account and stored track, so that pair is unique.
      if (stored.has(`${participantId}_${id}`)) continue;
      stored.add(`${participantId}_${id}`);
      requests.push(songRequest(participantId, id, next(3) === 0 ? ids[next(ids.length)] : undefined, 1_000 + next(4)));
    }
    const playlist = Array.from({ length: next(7) }, () => ids[next(ids.length)]);
    const expected = bruteForceSongs(requests, playlist);
    assert.deepEqual(splitSongs(requests, playlist), expected, `seed ${seed}`);
    assert.deepEqual(splitSongs(shuffled(requests, next), playlist), expected, `seed ${seed} shuffled`);
    assert.deepEqual(splitSongs([...requests].reverse(), playlist), expected, `seed ${seed} reversed`);

    // Rule-level invariants: no song in both lists, rows unique, and every account counted per song.
    const rowIds = [...expected.onPlaylist.map(({ trackId: id }) => id), ...expected.review.map(({ trackId: id }) => id)];
    assert.equal(new Set(rowIds).size, rowIds.length, `seed ${seed}: an ID has two rows`);
    const songs = groupRequestsBySong(requests);
    assert.equal(expected.onPlaylist.length + expected.review.length, songs.length, `seed ${seed}: song count`);
    const total = (list) => list.reduce((sum, { requestCount }) => sum + requestCount, 0);
    const perSong = songs.reduce((sum, song) => sum + new Set(song.requests.map(({ participantId }) => participantId)).size, 0);
    assert.equal(total(expected.onPlaylist) + total(expected.review), perSong, `seed ${seed}: lost or extra accounts`);
  }
});

test("cycles count as one song on the earliest playlist copy or one review row", () => {
  // X was relinked to Y for one guest and Y to X for another.
  const cycle = [songRequest("p1", "Y", "X", 2_000), songRequest("p2", "X", "Y", 1_000), songRequest("p1", "X", undefined, 3_000)];
  assert.deepEqual(splitSongs(cycle, ["Y", "X"]), { review: [], onPlaylist: [{ trackId: "Y", requestCount: 2 }] });
  assert.deepEqual(splitSongs(cycle, ["Q", "X", "Y"]), { review: [], onPlaylist: [{ trackId: "X", requestCount: 2 }] });
  const offList = splitSongs(cycle, ["Q"]);
  assert.deepEqual(offList.onPlaylist, []);
  assert.deepEqual(offList.review.map(({ trackId: id, requestCount, firstRequestedAt }) => [id, requestCount, firstRequestedAt]),
    [["X", 2, new Date(1_000).toISOString()]]);

  // A three-way cycle with only a requested ID on the playlist (no request is stored under it).
  const triangle = [songRequest("p1", "B", "A"), songRequest("p2", "C", "B"), songRequest("p3", "A", "C")];
  assert.deepEqual(splitSongs(triangle, ["C"]), { review: [], onPlaylist: [{ trackId: "C", requestCount: 3 }] });
  const onlyRequested = [songRequest("p1", "B", "A"), songRequest("p2", "C", "B")];
  assert.deepEqual(splitSongs(onlyRequested, ["A"]), { review: [], onPlaylist: [{ trackId: "A", requestCount: 2 }] });
});

test("a chain with every copy on the playlist counts once and leaves the other copies without a row", () => {
  const chain = [songRequest("p1", "Y", "X"), songRequest("p2", "Z", "Y"), songRequest("p1", "Z", "Y"), songRequest("p3", "X")];
  for (const playlist of [["X", "Y", "Z"], ["Z", "Y", "X"], ["Y", "Z", "X", "Y"]]) {
    assert.deepEqual(splitSongs(chain, playlist), { review: [], onPlaylist: [{ trackId: playlist[0], requestCount: 3 }] }, playlist.join());
  }
  // A self-link and a legacy request beside the chain change nothing.
  const withNoise = [...chain, songRequest("p4", "W", "W"), songRequest("p5", "V")];
  const split = splitSongs(withNoise, ["X"]);
  assert.deepEqual(split.onPlaylist, [{ trackId: "X", requestCount: 3 }]);
  assert.deepEqual(split.review.map(({ trackId: id }) => id).sort(), ["V", "W"]);
});

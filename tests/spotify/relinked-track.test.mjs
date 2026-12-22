import assert from "node:assert/strict";
import { randomUUID } from "node:crypto";
import process from "node:process";
import test from "node:test";
import { getFirestore, Timestamp } from "firebase-admin/firestore";
import { eventAccountKey } from "../../src/lib/events/event-participant.ts";
import { GuestSongRequests } from "../../src/lib/events/guest-song-requests.ts";
import { GuestTrackLink } from "../../src/lib/events/guest-track-link.ts";
import { parseSongRequestInput } from "../../src/lib/events/song-request-input.ts";
import { getFirebaseAdminApp } from "../../src/lib/firebase/admin.ts";
import { SpotifyAppTokens } from "../../src/lib/spotify/app-token.ts";

process.env.FIREBASE_AUTH_EMULATOR_HOST = "127.0.0.1:9099";
process.env.FIRESTORE_EMULATOR_HOST = "127.0.0.1:8080";
process.env.NEXT_PUBLIC_FIREBASE_PROJECT_ID = "demo-taal";

const db = getFirestore(getFirebaseAdminApp());
const credentials = { clientId: "test-client", clientSecret: "test-secret" };
const requestedId = "4uLU6hMCjMI75M1A2tKUQC";
const copyId = "1111111111111111111111";

async function createEvent(t) {
  const event = db.collection("events").doc(`test-${randomUUID()}`);
  t.after(() => db.recursiveDelete(event));
  await event.create({ ownerUid: `host-${randomUUID()}`, name: "Relinked track event", startAt: null, listed: false });
  return event;
}

async function addGuest(event) {
  const uid = `guest-${randomUUID()}`;
  await event.collection("participants").doc(eventAccountKey(uid)).create({
    uid, membershipStatus: "active", blockedAt: null, rsvpStatus: "confirmed", waitlistPosition: null,
    joinedAt: Timestamp.now(),
  });
  return uid;
}

function catalogTrack(id, extra = {}) {
  return {
    type: "track", id, name: "Relinked song", artists: [{ name: "Sample artist" }], album: { name: "Album", images: [] },
    duration_ms: 200_000, ...extra,
  };
}

/** Fake Spotify that answers the requested ID with a playable copy and no `linked_from`, as after Feb 2026. */
function spotify(answer = () => catalogTrack(copyId)) {
  const lookups = [];
  const send = async (url) => {
    if (url.origin === "https://accounts.spotify.com") {
      return globalThis.Response.json({ access_token: "app-token", token_type: "Bearer", expires_in: 3600 });
    }
    const id = url.pathname.split("/").at(-1);
    lookups.push(id);
    const body = id === requestedId ? answer() : catalogTrack(id);
    return body ? globalThis.Response.json(body) : globalThis.Response.json({ error: { status: 404 } }, { status: 404 });
  };
  const tokens = new SpotifyAppTokens(send);
  return {
    lookups,
    links: new GuestTrackLink(credentials, db, tokens, send),
    requests: new GuestSongRequests(credentials, db, tokens, send),
  };
}

const request = (requests, eventId, uid, trackId) =>
  requests.submit(eventId, { uid, sessionKey: `session-${uid}` }, parseSongRequestInput({ trackId, name: "Sam" }));

test("a pasted link to a relinked track shows the playable copy without linked_from", async (t) => {
  const event = await createEvent(t);
  const uid = await addGuest(event);
  const { links, lookups } = spotify();

  const result = await links.resolve(event.id, uid, requestedId);
  assert.equal(result.status, "found");
  assert.equal(result.track.id, copyId);
  assert.equal(result.track.url, `https://open.spotify.com/track/${copyId}`);
  assert.deepEqual(lookups, [requestedId]);
});

test("a confirmed guest can request a relinked track, and repeats return the saved request", async (t) => {
  const event = await createEvent(t);
  const uid = await addGuest(event);
  const { requests, lookups } = spotify();

  const created = await request(requests, event.id, uid, requestedId);
  assert.equal(created.status, "created");
  assert.equal(created.request.track.id, copyId);
  const saved = await event.collection("songRequests").doc(`${eventAccountKey(uid)}_${copyId}`).get();
  assert.equal(saved.get("trackId"), copyId);

  // The original ID needs a lookup to find the copy; the copy's ID is answered from Firestore.
  assert.deepEqual(await request(requests, event.id, uid, requestedId), { status: "existing", request: created.request });
  assert.deepEqual(await request(requests, event.id, uid, copyId), { status: "existing", request: created.request });
  assert.deepEqual(lookups, [requestedId, requestedId]);
  assert.equal((await event.collection("songRequests").count().get()).data().count, 1);
});

test("unknown, unplayable, contradicting, and malformed answers stay unavailable", async (t) => {
  const event = await createEvent(t);
  const uid = await addGuest(event);
  const answers = [
    () => null,
    () => catalogTrack(copyId, { is_playable: false }),
    () => catalogTrack(copyId, { linked_from: { id: "2222222222222222222222" } }),
    () => catalogTrack(copyId, { type: "episode" }),
    () => catalogTrack(copyId, { is_local: true }),
    () => ({ id: copyId }),
  ];
  for (const answer of answers) {
    const { links, requests } = spotify(answer);
    assert.equal((await links.resolve(event.id, uid, requestedId)).status, "track_unavailable", String(answer));
    assert.equal((await request(requests, event.id, uid, requestedId)).status, "track_unavailable", String(answer));
    // Each answer uses two lookups of the guest's budget; reset it so the loop stays under the limit.
    await event.collection("trackSearchAttempts").doc(eventAccountKey(uid)).delete();
  }
  assert.equal((await event.collection("songRequests").count().get()).data().count, 0);
});

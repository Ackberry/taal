import assert from "node:assert/strict";
import { createHash, randomUUID } from "node:crypto";
import process from "node:process";
import test from "node:test";
import { getFirestore, Timestamp } from "firebase-admin/firestore";
import { eventAccountKey } from "../../src/lib/events/event-participant.ts";
import { encodeTracklist, readEventTracklist } from "../../src/lib/events/event-tracklist.ts";
import { EventPlaylistUnavailable, HostEventPlaylist } from "../../src/lib/events/host-event-playlist.ts";
import {
  approvalTrackLimit,
  EventTracklistSyncRequired,
  HostSongRequestApproval,
  parseApprovalTrackIds,
  PlaylistCreationInProgress,
  SongRequestsNotPending,
} from "../../src/lib/events/host-song-request-approval.ts";
import { HostSongRequests } from "../../src/lib/events/host-song-requests.ts";
import { GuestSongRequests } from "../../src/lib/events/guest-song-requests.ts";
import { parseSongRequestInput } from "../../src/lib/events/song-request-input.ts";
import { getFirebaseAdminApp } from "../../src/lib/firebase/admin.ts";
import { SpotifyPlaylistError } from "../../src/lib/spotify/client.ts";
import { SpotifyAppTokens } from "../../src/lib/spotify/app-token.ts";
import { SpotifyConnectionError } from "../../src/lib/spotify/connections.ts";
import { appOrigin, signIn } from "../events/emulator-session.mjs";

process.env.FIREBASE_AUTH_EMULATOR_HOST = "127.0.0.1:9099";
process.env.FIRESTORE_EMULATOR_HOST = "127.0.0.1:8080";
process.env.NEXT_PUBLIC_FIREBASE_PROJECT_ID = "demo-taal";

const db = getFirestore(getFirebaseAdminApp());
const config = { clientId: "test-client", clientSecret: "test-secret", redirectUri: appOrigin + "/api/host/spotify/callback" };
const accountId = "spotify-stable-account";
const userId = "spotify-current-user";
const eventName = "Approval event";
const firstId = "4uLU6hMCjMI75M1A2tKUQC";
const secondId = "7ouMYWpwJ422jRcDASZB7P";
const unrequestedId = "1111111111111111111111";

function storedTrack(id) {
  return {
    id, name: `Song ${id.slice(0, 4)}`, artists: ["First artist"], album: "Album", imageUrl: null, durationMs: null,
    url: `https://open.spotify.com/track/${id}`,
  };
}

async function fixture(t, fields = {}) {
  const owner = await signIn();
  const sessionKey = createHash("sha256").update(owner.cookie.slice(owner.cookie.indexOf("=") + 1)).digest("hex");
  const approval = db.collection("hostAccounts").doc(owner.uid);
  const connection = db.collection("spotifyConnections").doc(owner.uid);
  const event = db.collection("events").doc(`test-${randomUUID()}`);
  t.after(() => Promise.all([db.recursiveDelete(event), approval.delete(), connection.delete()]));
  const batch = db.batch()
    .create(approval, {})
    .create(event, { ownerUid: owner.uid, name: eventName, startAt: null, listed: false, ...fields })
    .create(connection, {
      accountId,
      connectionId: randomUUID(),
      accessToken: "spotify-access",
      refreshToken: "spotify-refresh",
      accessTokenExpiresAt: Timestamp.fromMillis(Date.now() + 3_600_000),
      scopes: ["playlist-read-private", "playlist-read-collaborative", "playlist-modify-private", "playlist-modify-public"],
    });
  for (const [index, id] of [firstId, secondId].entries()) {
    const uid = `guest-${randomUUID()}`;
    const participantId = eventAccountKey(uid);
    batch.create(event.collection("songRequests").doc(`${participantId}_${id}`), {
      uid, participantId, trackId: id, track: storedTrack(id), name: `Guest ${index}`,
      createdAt: Timestamp.fromMillis(Date.now() - 1_000 + index),
    });
  }
  await batch.commit();
  return { owner, approval, connection, event, session: { uid: owner.uid, sessionKey } };
}

/**
 * Fake Spotify Web API for the connected account. `onCreate` runs for each create request with the playlist
 * Spotify would make. It can return a response instead of the default 201, after storing the playlist or not.
 */
function spotify({ onCreate } = {}) {
  const state = { account: accountId, creates: [], lists: 0, playlists: [], calls: 0 };
  const send = async (url, options = {}) => {
    state.calls++;
    assert.equal(url.origin, "https://api.spotify.com");
    assert.equal(options.headers.authorization, "Bearer spotify-access");
    const method = options.method ?? "GET";
    if (url.pathname === "/v1/me") return globalThis.Response.json({ account_id: state.account, id: userId });
    if (url.pathname === "/v1/me/playlists" && method === "POST") {
      const body = JSON.parse(options.body);
      state.creates.push(body);
      const playlist = { id: `created${state.creates.length}`, name: body.name, description: body.description,
        public: body.public, owner: { id: userId } };
      const custom = await onCreate?.(playlist, state);
      if (custom) return custom;
      state.playlists.push(playlist);
      return globalThis.Response.json(playlist, { status: 201 });
    }
    if (url.pathname === "/v1/me/playlists") {
      state.lists++;
      return globalThis.Response.json({ items: state.playlists, next: null });
    }
    const playlist = state.playlists.find(({ id }) => url.pathname === `/v1/playlists/${id}`);
    assert.ok(playlist && method === "GET", `${method} ${url.pathname}`);
    return globalThis.Response.json(playlist);
  };
  return { state, send, approvals: new HostSongRequestApproval(config, db, send) };
}

async function expectPending(event, ownerUid, ids = [firstId, secondId]) {
  const review = await new HostSongRequests(db).review(event.id, ownerUid);
  assert.equal(review.status, "ready");
  assert.deepEqual(review.tracks.map(({ track }) => track.id), ids);
  assert.equal((await event.collection("songRequests").count().get()).data().count, 2);
}

async function expectUnlinked(event) {
  const saved = (await event.get()).data();
  assert.equal(saved.spotifyPlaylist, undefined);
  assert.equal(saved.spotifyTracklist, undefined);
  assert.notEqual(saved.spotifyPlaylistCreation?.active, true, "a failed attempt released its reservation");
}

function errorCode(code) {
  return (error) => error instanceof SpotifyPlaylistError && error.code === code;
}

test("submitting a request and viewing the queue create no playlist", async (t) => {
  const { owner, event, session } = await fixture(t);
  const guest = `guest-${randomUUID()}`;
  await event.collection("participants").doc(eventAccountKey(guest)).create({
    uid: guest, membershipStatus: "active", blockedAt: null, rsvpStatus: "confirmed", waitlistPosition: null,
    joinedAt: Timestamp.now(),
  });
  const urls = [];
  const send = async (url) => {
    urls.push(`${url.origin}${url.pathname}`);
    if (url.origin === "https://accounts.spotify.com") {
      return globalThis.Response.json({ access_token: "app-token", token_type: "Bearer", expires_in: 3600 });
    }
    return globalThis.Response.json({
      type: "track", id: unrequestedId, name: "Another song", artists: [{ name: "Artist" }],
      album: { name: "Album", images: [] }, duration_ms: 200_000,
    });
  };
  const requests = new GuestSongRequests(config, db, new SpotifyAppTokens(send), send);
  const submitted = await requests.submit(event.id, { uid: guest, sessionKey: `session-${guest}` },
    parseSongRequestInput({ trackId: unrequestedId, name: "Guest" }));
  assert.equal(submitted.status, "created");

  const review = await fetch(`${appOrigin}/api/host/events/${event.id}/song-requests/review`, { headers: { cookie: owner.cookie } });
  assert.equal(review.status, 200);
  assert.equal((await review.json()).tracks.length, 3);
  const page = await fetch(`${appOrigin}/host/events/${event.id}/song-requests/review`, { headers: { cookie: owner.cookie } });
  assert.equal(page.status, 200);
  const html = await page.text();
  assert.match(html, /Add selected/);
  assert.match(html, /playlist may be public on Spotify/);
  assert.ok((await new HostSongRequests(db).review(event.id, session.uid)).tracks.length === 3);

  assert.ok(urls.every((url) => !url.endsWith("/v1/me/playlists")), urls.join(", "));
  const saved = (await event.get()).data();
  assert.equal(saved.spotifyPlaylist, undefined);
  assert.equal(saved.spotifyPlaylistCreation, undefined);
});

test("the first approval requests private visibility and links the event playlist with an empty tracklist", async (t) => {
  const { event, session } = await fixture(t);
  const { state, approvals } = spotify();

  const result = await approvals.approve(event.id, session, [firstId]);
  assert.deepEqual(result, { playlist: { id: "created1", name: eventName }, created: true });
  assert.equal(state.creates.length, 1);
  const [body] = state.creates;
  assert.equal(body.name, eventName);
  assert.equal(body.public, false);
  assert.match(body.description, /^Song requests from Taal\. Ref [0-9a-f-]{36}$/);

  const saved = (await event.get()).data();
  assert.deepEqual(saved.spotifyPlaylist, { id: "created1", name: eventName, accountId });
  assert.ok(saved.spotifyPlaylistLinkId);
  assert.equal(saved.spotifyTracklist.partCount, encodeTracklist([]).length);
  assert.equal(saved.spotifyPlaylistCreation, undefined);
  assert.deepEqual(await readEventTracklist(event.id, db), []);
  const audit = await event.collection("auditEntries").get();
  assert.deepEqual(audit.docs.map((doc) => doc.get("action")), ["event_spotify_playlist_created"]);

  // The songs were not added to Spotify; every request is still pending in the review queue.
  await expectPending(event, session.uid);

  // Later approvals reuse the link without calling Spotify.
  const calls = state.calls;
  assert.deepEqual(await approvals.approve(event.id, session, [firstId, secondId]),
    { playlist: { id: "created1", name: eventName }, created: false });
  assert.equal(state.calls, calls);
  assert.equal(state.creates.length, 1);
});

test("approval accepts a public playlist and reuses it on retry", async (t) => {
  const { event, session } = await fixture(t);
  const { state, approvals } = spotify({
    onCreate: (playlist) => { playlist.public = true; },
  });
  const first = await approvals.approve(event.id, session, [firstId]);
  assert.equal(first.created, true);
  const retry = await approvals.approve(event.id, session, [firstId]);
  assert.deepEqual(retry, { playlist: first.playlist, created: false });
  assert.equal(state.creates.length, 1);
  await expectPending(event, session.uid);
});

// Without the reservation, the second approval would wait on the held create call, so fail instead of hanging.
test("concurrent approvals make one Spotify create call and share the playlist", { timeout: 20_000 }, async (t) => {
  const { event, session } = await fixture(t);
  let started;
  let release;
  const creating = new Promise((resolve) => { started = resolve; });
  const gate = new Promise((resolve) => { release = resolve; });
  const { state, approvals } = spotify({ onCreate: async () => { started(); await gate; } });

  const first = approvals.approve(event.id, session, [firstId]);
  await creating;
  await assert.rejects(approvals.approve(event.id, session, [secondId]), (error) => {
    assert.ok(error instanceof PlaylistCreationInProgress);
    // The reservation must outlast five Spotify requests that each run into their 10-second timeout.
    assert.ok(error.retryAfter > 60 && error.retryAfter <= 120);
    return true;
  });
  release();
  assert.equal((await first).created, true);
  assert.deepEqual(await approvals.approve(event.id, session, [secondId]),
    { playlist: { id: "created1", name: eventName }, created: false });
  assert.equal(state.creates.length, 1);

  // Many approvals at once still produce a single create call.
  const { event: other, session: otherSession } = await fixture(t);
  const burst = spotify();
  const results = await Promise.allSettled(
    Array.from({ length: 5 }, () => burst.approvals.approve(other.id, otherSession, [firstId])),
  );
  assert.equal(burst.state.creates.length, 1);
  for (const result of results) {
    if (result.status === "rejected") assert.ok(result.reason instanceof PlaylistCreationInProgress, String(result.reason));
    else assert.equal(result.value.playlist.id, "created1");
  }
});

test("an existing playlist selection is kept without calling Spotify", async (t) => {
  const chosen = { id: "chosenPlaylist", name: "Chosen playlist" };
  const parts = encodeTracklist([]);
  const { event, session } = await fixture(t, {
    spotifyPlaylist: { ...chosen, accountId }, spotifyPlaylistLinkId: randomUUID(),
    spotifyTracklist: { revision: randomUUID(), partCount: parts.length },
  });
  await Promise.all(parts.map((data, index) => event.collection("tracklistParts").doc(String(index)).set({ data })));
  const { state, approvals } = spotify();

  assert.deepEqual(await approvals.approve(event.id, session, [firstId]), { playlist: chosen, created: false });
  assert.equal(state.calls, 0);
  assert.deepEqual((await event.get()).get("spotifyPlaylist"), { ...chosen, accountId });
});

test("a playlist the owner links during creation is kept", async (t) => {
  const { event, session } = await fixture(t);
  const chosen = { id: "chosenPlaylist", name: "Chosen playlist", owner: { id: userId } };
  const fake = spotify({
    onCreate: async (playlist, state) => {
      state.playlists.push(chosen);
      await new HostEventPlaylist(config, db, fake.send).save(event.id, session, chosen.id);
      state.playlists.push(playlist);
      return globalThis.Response.json(playlist, { status: 201 });
    },
  });

  assert.deepEqual(await fake.approvals.approve(event.id, session, [firstId]),
    { playlist: { id: chosen.id, name: chosen.name }, created: false });
  const saved = (await event.get()).data();
  assert.deepEqual(saved.spotifyPlaylist, { id: chosen.id, name: chosen.name, accountId });
  assert.equal(saved.spotifyPlaylistCreation, undefined);
});

test("an expired reservation is taken over, and the stalled attempt's playlist is recovered by its marker", async (t) => {
  const stalled = randomUUID();
  const reservation = (expiresAt) => ({
    attemptId: stalled, accountId, active: true, expiresAt: Timestamp.fromMillis(expiresAt), unresolvedAttemptIds: [],
  });

  const { event: held, session: heldSession } = await fixture(t, { spotifyPlaylistCreation: reservation(Date.now() + 30_000) });
  const waiting = spotify();
  await assert.rejects(waiting.approvals.approve(held.id, heldSession, [firstId]), PlaylistCreationInProgress);
  assert.equal(waiting.state.creates.length, 0);

  const { event, session } = await fixture(t, { spotifyPlaylistCreation: reservation(Date.now() - 1) });
  const { state, approvals } = spotify();
  state.playlists.push(
    { id: "unrelated", name: eventName, description: "My own playlist", owner: { id: userId } },
    { id: "stalledPlaylist", name: eventName, description: `Song requests from Taal. Ref ${stalled}`, owner: { id: userId } },
  );

  assert.deepEqual(await approvals.approve(event.id, session, [firstId]),
    { playlist: { id: "stalledPlaylist", name: eventName }, created: true });
  assert.equal(state.creates.length, 0);
  assert.equal(state.lists, 1);
  assert.equal((await event.get()).get("spotifyPlaylist").id, "stalledPlaylist");
  await expectPending(event, session.uid);
});

test("an expired reservation with no recoverable playlist creates one", async (t) => {
  const { event, session } = await fixture(t, {
    spotifyPlaylistCreation: {
      attemptId: randomUUID(), accountId, active: true, expiresAt: Timestamp.fromMillis(Date.now() - 1), unresolvedAttemptIds: [],
    },
  });
  const { state, approvals } = spotify();
  assert.equal((await approvals.approve(event.id, session, [firstId])).created, true);
  assert.equal(state.lists, 1);
  assert.equal(state.creates.length, 1);
});

test("failed creation leaves requests pending, and a retry works", async (t) => {
  const failures = [
    { name: "rate limited", response: () => new globalThis.Response("{}", { status: 429, headers: { "retry-after": "7" } }),
      check: (error) => errorCode("spotify_rate_limited")(error) && error.retryAfter === 7 },
    { name: "authorization revoked", response: () => new globalThis.Response("{}", { status: 401 }),
      check: errorCode("spotify_reconnect_required") },
    { name: "Spotify down", response: () => new globalThis.Response("{}", { status: 503 }), check: errorCode("spotify_unavailable") },
    { name: "timeout", response: () => { throw new globalThis.DOMException("timed out", "TimeoutError"); }, check: errorCode("spotify_unavailable") },
  ];
  for (const failure of failures) {
    const { event, session } = await fixture(t);
    let fail = true;
    const { state, approvals } = spotify({ onCreate: () => fail ? failure.response() : undefined });

    await assert.rejects(approvals.approve(event.id, session, [firstId]), failure.check, failure.name);
    await expectUnlinked(event);
    await expectPending(event, session.uid);

    fail = false;
    assert.equal((await approvals.approve(event.id, session, [firstId])).created, true, failure.name);
    assert.equal(state.creates.length, 2, failure.name);
    await expectPending(event, session.uid);
  }
});

test("a retry after an ambiguous failure links the playlist Spotify did create", async (t) => {
  const { event, session } = await fixture(t);
  let fail = true;
  const { state, approvals } = spotify({
    onCreate: (playlist, current) => {
      if (!fail) return undefined;
      // Spotify can list a playlist as public even when creation requested private visibility.
      current.playlists.push({ ...playlist, public: true });
      return new globalThis.Response("{}", { status: 502 });
    },
  });

  await assert.rejects(approvals.approve(event.id, session, [firstId]), errorCode("spotify_unavailable"));
  await expectUnlinked(event);
  const unresolved = (await event.get()).get("spotifyPlaylistCreation").unresolvedAttemptIds;
  assert.equal(unresolved.length, 1);

  fail = false;
  assert.deepEqual(await approvals.approve(event.id, session, [firstId]),
    { playlist: { id: "created1", name: eventName }, created: true });
  assert.equal(state.creates.length, 1, "no duplicate playlist");
  assert.equal((await event.get()).get("spotifyPlaylistCreation"), undefined);
});

test("failed saves of a recovered playlist keep the marker that finds it", async (t) => {
  const { event, session, connection } = await fixture(t);
  const { state, send } = spotify({
    onCreate: (playlist, current) => {
      current.playlists.push(playlist);
      return new globalThis.Response("{}", { status: 502 });
    },
  });
  let reconnect = true;
  const approvals = new HostSongRequestApproval(config, db, async (url, options) => {
    // The owner reconnects the same account during the lookup, so saving the recovered playlist fails.
    if (reconnect && url.pathname === "/v1/me/playlists" && !options.method) {
      await connection.update({ connectionId: randomUUID() });
    }
    return send(url, options);
  });

  await assert.rejects(approvals.approve(event.id, session, [firstId]), errorCode("spotify_unavailable"));
  const unresolved = (await event.get()).get("spotifyPlaylistCreation").unresolvedAttemptIds;
  // More failures than the number of attempts Taal remembers.
  for (let retry = 0; retry < 6; retry++) {
    await assert.rejects(approvals.approve(event.id, session, [firstId]), errorCode("spotify_unavailable"));
  }
  assert.deepEqual((await event.get()).get("spotifyPlaylistCreation").unresolvedAttemptIds, unresolved);

  reconnect = false;
  assert.deepEqual(await approvals.approve(event.id, session, [firstId]),
    { playlist: { id: "created1", name: eventName }, created: true });
  assert.equal(state.creates.length, 1, "no duplicate playlist");
});

test("Spotify must be connected to the same account for the whole approval", async (t) => {
  const { event, session, connection } = await fixture(t);
  await connection.delete();
  const missing = spotify();
  await assert.rejects(missing.approvals.approve(event.id, session, [firstId]), errorCode("spotify_reconnect_required"));
  assert.equal(missing.state.calls, 0);
  await expectUnlinked(event);

  // The owner reconnects a different account while the playlist is being created.
  const { event: switched, session: switchedSession, connection: switchedConnection } = await fixture(t);
  let switchAccount = true;
  const fake = spotify({
    onCreate: async () => {
      if (!switchAccount) return;
      switchAccount = false;
      await switchedConnection.update({ accountId: "spotify-other-account", connectionId: randomUUID() });
    },
  });
  await assert.rejects(fake.approvals.approve(switched.id, switchedSession, [firstId]), errorCode("spotify_unavailable"));
  await expectUnlinked(switched);
  await expectPending(switched, switchedSession.uid);

  // The retry uses the new account and doesn't adopt the old account's playlist.
  fake.state.account = "spotify-other-account";
  const lists = fake.state.lists;
  assert.deepEqual(await fake.approvals.approve(switched.id, switchedSession, [firstId]),
    { playlist: { id: "created2", name: eventName }, created: true });
  assert.equal(fake.state.lists, lists);
  assert.equal((await switched.get()).get("spotifyPlaylist").accountId, "spotify-other-account");

  // A token for a different account than the saved connection is refused before creating.
  const { event: mismatched, session: mismatchedSession } = await fixture(t);
  const wrong = spotify();
  wrong.state.account = "spotify-other-account";
  await assert.rejects(wrong.approvals.approve(mismatched.id, mismatchedSession, [firstId]), errorCode("spotify_reconnect_required"));
  assert.equal(wrong.state.creates.length, 0);
  await expectUnlinked(mismatched);
});

test("approval input must name distinct pending tracks of the owner's event", async (t) => {
  for (const value of [undefined, "id", [], [firstId, firstId], ["not-a-track"], [42],
    Array.from({ length: approvalTrackLimit + 1 }, (_, index) => String(index).padStart(22, "0"))]) {
    assert.equal(parseApprovalTrackIds(value), null, JSON.stringify(value));
  }
  assert.deepEqual(parseApprovalTrackIds([firstId, secondId]), [firstId, secondId]);

  const { event, session, approval } = await fixture(t);
  const { state, approvals } = spotify();
  await assert.rejects(approvals.approve(event.id, session, [firstId, unrequestedId]), SongRequestsNotPending);
  await assert.rejects(approvals.approve("Not An Event", session, [firstId]), EventPlaylistUnavailable);
  const other = await signIn();
  await assert.rejects(approvals.approve(event.id, { uid: other.uid, sessionKey: session.sessionKey }, [firstId]),
    EventPlaylistUnavailable);
  await approval.delete();
  await assert.rejects(approvals.approve(event.id, session, [firstId]),
    (error) => error instanceof SpotifyConnectionError && error.code === "host_approval_required");
  assert.equal(state.calls, 0);
  await expectUnlinked(event);

  // With a linked playlist, a track already on it isn't pending, and an unsynced tracklist blocks approval.
  const linked = { spotifyPlaylist: { id: "linkedPlaylist", name: "Linked", accountId } };
  const { event: unsynced, session: unsyncedSession } = await fixture(t, linked);
  await assert.rejects(approvals.approve(unsynced.id, unsyncedSession, [firstId]), EventTracklistSyncRequired);
  const parts = encodeTracklist([{ id: firstId, name: "Song", artists: [] }]);
  const { event: synced, session: syncedSession } = await fixture(t, {
    ...linked, spotifyTracklist: { revision: randomUUID(), partCount: parts.length },
  });
  await Promise.all(parts.map((data, index) => synced.collection("tracklistParts").doc(String(index)).set({ data })));
  await assert.rejects(approvals.approve(synced.id, syncedSession, [firstId]), SongRequestsNotPending);
  assert.equal(state.calls, 0);
});

test("the approval route checks the session, origin, owner, and input", async (t) => {
  const { owner, event } = await fixture(t);
  const path = `${appOrigin}/api/host/events/${event.id}/song-requests/approve`;
  const post = (account, body = { trackIds: [firstId] }, headers = {}) => fetch(path, {
    method: "POST",
    headers: { origin: appOrigin, "content-type": "application/json", ...(account && { cookie: account.cookie }), ...headers },
    body: typeof body === "string" ? body : JSON.stringify(body),
  });
  async function expectError(response, status, code) {
    assert.equal(response.status, status, await response.clone().text());
    assert.equal(response.headers.get("cache-control"), "no-store");
    const body = await response.json();
    assert.deepEqual(Object.keys(body).sort(), ["code", "message"]);
    assert.equal(body.code, code);
  }

  await expectError(await post(null), 401, "sign_in_required");
  await expectError(await post(owner, undefined, { origin: "https://example.test" }), 403, "invalid_origin");
  await expectError(await post(owner, undefined, { "content-type": "text/plain" }), 415, "invalid_content_type");
  for (const body of [{}, { trackIds: [] }, { trackIds: [firstId, firstId] }, { trackIds: [firstId], extra: true }, "{"]) {
    await expectError(await post(owner, body), 400, "invalid_input");
  }
  await expectError(await post(await signIn()), 404, "event_unavailable");
  await expectError(await post(owner, { trackIds: [unrequestedId] }), 409, "tracks_not_pending");

  // A linked playlist is reused, so this succeeds without reaching Spotify.
  const parts = encodeTracklist([]);
  await event.update({
    spotifyPlaylist: { id: "linkedPlaylist", name: "Linked", accountId },
    spotifyTracklist: { revision: randomUUID(), partCount: parts.length },
  });
  await Promise.all(parts.map((data, index) => event.collection("tracklistParts").doc(String(index)).set({ data })));
  const response = await post(owner, { trackIds: [firstId, secondId] });
  assert.equal(response.status, 200);
  assert.equal(response.headers.get("cache-control"), "no-store");
  assert.deepEqual(await response.json(), { playlist: { id: "linkedPlaylist", name: "Linked" }, created: false });
});

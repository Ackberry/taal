import assert from "node:assert/strict";
import { randomUUID } from "node:crypto";
import test from "node:test";
import { setTimeout } from "node:timers/promises";
import { Timestamp } from "firebase-admin/firestore";
import { eventAccountKey } from "../../src/lib/events/event-participant.ts";
import { encodeTracklist, readEventTracklist } from "../../src/lib/events/event-tracklist.ts";
import { EventPlaylistUnavailable, EventTracklistChanged, HostEventPlaylist } from "../../src/lib/events/host-event-playlist.ts";
import {
  PlaylistAddInProgress,
  playlistAddReservationMs,
  playlistAddUnconfirmedHoldMs,
  playlistReadBudgetMs,
  SongRequestsNotPending,
  TracklistChangedAfterAdd,
} from "../../src/lib/events/host-song-request-approval.ts";
import { HostSongRequests } from "../../src/lib/events/host-song-requests.ts";
import { TrackRequestCounts } from "../../src/lib/events/track-request-counts.ts";
import {
  addSpotifyPlaylistTracks,
  readOwnedSpotifyPlaylistTracks,
  SpotifyPlaylistAddUncertain,
  SpotifyPlaylistDeadlineExceeded,
  spotifyRequestTimeoutMs,
} from "../../src/lib/spotify/playlists.ts";
import {
  accountId, approved, config, db, errorCode, eventName, firstId, fixture, secondId, spotify, storedTrack, userId,
} from "./approval-fixtures.mjs";

const playlist = { id: "eventPlaylist", name: "Event playlist" };
const thirdId = "3333333333333333333333";
const relinkedId = "5555555555555555555555";
const song = (id) => ({ id, name: `Song ${id.slice(0, 4)}`, artists: ["First artist"] });
const added = () => globalThis.Response.json({ snapshot_id: "snapshot-added" }, { status: 201 });

/** An event linked to `playlist`, whose saved tracklist is `saved` and whose Spotify copy holds `items`. */
async function linkedFixture(t, { items = [], saved = [] } = {}, options = {}) {
  const parts = encodeTracklist(saved);
  const setup = await fixture(t, {
    spotifyPlaylist: { ...playlist, accountId },
    spotifyPlaylistLinkId: randomUUID(),
    spotifyTracklist: { revision: randomUUID(), partCount: parts.length },
  });
  await Promise.all(parts.map((data, index) => setup.event.collection("tracklistParts").doc(String(index)).set({ data })));
  const fake = spotify(options);
  fake.state.playlists.push({ ...playlist, owner: { id: userId }, items: items.map(song) });
  return { ...setup, ...fake, remote: fake.state.playlists[0] };
}

/** Stores another guest's request. */
async function addRequest(event, trackId, fields = {}) {
  const uid = `guest-${randomUUID()}`;
  const participantId = eventAccountKey(uid);
  const ref = event.collection("songRequests").doc(`${participantId}_${trackId}`);
  await ref.create({
    uid, participantId, trackId, track: storedTrack(trackId), name: "Later guest", createdAt: Timestamp.now(), ...fields,
  });
  return ref;
}

async function review(event, session) {
  const result = await new HostSongRequests(db).review(event.id, session.uid);
  assert.equal(result.status, "ready");
  return {
    pending: result.tracks.map(({ track, requestCount }) => [track.id, requestCount]),
    linked: result.linked.map(({ track, requestCount }) => [track.id, requestCount]),
    result,
  };
}

const savedIds = async (event) => (await readEventTracklist(event.id, db)).map(({ id }) => id);

test("the add reservation outlasts the bounded Spotify work", () => {
  // The read stops at its budget, the add gets one request timeout, and 30 seconds remain for the save.
  assert.ok(playlistReadBudgetMs + spotifyRequestTimeoutMs + 30_000 <= playlistAddReservationMs);
});

test("a selection or batch goes to the current playlist, and unselected requests stay pending", async (t) => {
  const { event, session, approvals, state, remote } = await linkedFixture(t, { items: [thirdId], saved: [song(thirdId)] });
  await addRequest(event, thirdId);
  const unselected = "6666666666666666666666";
  await addRequest(event, unselected);

  assert.deepEqual(await approvals.approve(event.id, session, [secondId, firstId]),
    approved(playlist, false, [secondId, firstId]));
  assert.deepEqual(state.adds, [[secondId, firstId]], "one request in selection order");
  assert.deepEqual(remote.items.map(({ id }) => id), [thirdId, secondId, firstId]);
  assert.deepEqual(await savedIds(event), [thirdId, secondId, firstId]);

  // Added tracks move from review to the synced tracklist with their counts.
  const lists = await review(event, session);
  assert.deepEqual(lists.pending, [[unselected, 1]]);
  assert.deepEqual(lists.linked, [[thirdId, 1], [secondId, 1], [firstId, 1]]);
  const saved = (await event.get()).data();
  assert.equal(saved.spotifyPlaylistAdd, undefined);
  assert.deepEqual(saved.spotifyPlaylist, { ...playlist, accountId });

  assert.deepEqual(await approvals.approve(event.id, session, [unselected]), approved(playlist, false, [unselected]));
  assert.deepEqual((await review(event, session)).pending, []);
});

test("only the event owner can start a write", async (t) => {
  const { event, session, approvals, state } = await linkedFixture(t);
  const other = await fixture(t);
  await assert.rejects(approvals.approve(event.id, other.session, [firstId]), EventPlaylistUnavailable);
  await assert.rejects(approvals.approve(other.event.id, session, [firstId]), EventPlaylistUnavailable);
  assert.deepEqual(state.adds, []);
  assert.equal(state.calls, 0);
});

test("closure during the playlist read stops approval before it adds tracks", async (t) => {
  const { event, session, approvals, state } = await linkedFixture(t, {}, {
    onRead: async () => {
      await event.update({ closedAt: Timestamp.now() });
    },
  });
  await assert.rejects(approvals.approve(event.id, session, [firstId]), EventPlaylistUnavailable);
  assert.deepEqual(state.adds, []);
  assert.deepEqual((await event.get()).get("spotifyPlaylist"), { ...playlist, accountId });
});

test("songs already on the playlist get no second copy, and a stale tracklist is refreshed", async (t) => {
  // The host added the first track in Spotify after the last sync.
  const { event, session, approvals, state } = await linkedFixture(t, { items: [thirdId, firstId], saved: [song(thirdId)] });
  assert.deepEqual((await review(event, session)).pending.map(([id]) => id), [firstId, secondId]);

  assert.deepEqual(await approvals.approve(event.id, session, [firstId, secondId]),
    approved(playlist, false, [secondId], [firstId]));
  assert.deepEqual(state.adds, [[secondId]]);
  assert.deepEqual(await savedIds(event), [thirdId, firstId, secondId]);
  const lists = await review(event, session);
  assert.deepEqual(lists.pending, []);
  assert.deepEqual(lists.linked, [[thirdId, 0], [firstId, 1], [secondId, 1]], "the present track keeps its count");

  // When every selected song is present, nothing is sent.
  const other = await linkedFixture(t, { items: [firstId], saved: [] });
  assert.deepEqual(await other.approvals.approve(other.event.id, other.session, [firstId]),
    approved(playlist, false, [], [firstId]));
  assert.deepEqual(other.state.adds, []);
  assert.deepEqual(await savedIds(other.event), [firstId]);
});

test("a playlist recovered by its marker is read before adding", async (t) => {
  const stalled = randomUUID();
  const { event, session } = await fixture(t, {
    spotifyPlaylistCreation: {
      attemptId: stalled, accountId, active: true, expiresAt: Timestamp.fromMillis(Date.now() - 1), unresolvedAttemptIds: [],
    },
  });
  const { state, approvals } = spotify();
  // The host already put the first track on the playlist the stalled attempt created.
  state.playlists.push({
    id: "stalledPlaylist", name: eventName, description: `Song requests from Taal. Ref ${stalled}`,
    owner: { id: userId }, items: [song(firstId)],
  });

  assert.deepEqual(await approvals.approve(event.id, session, [firstId, secondId]),
    approved({ id: "stalledPlaylist", name: eventName }, true, [secondId], [firstId]));
  assert.deepEqual(state.adds, [[secondId]]);
  assert.deepEqual(await savedIds(event), [firstId, secondId]);
});

test("a relinked request counts as present when any ID of its song is on the playlist", async (t) => {
  // The guest asked for the first track; Spotify relinked it to a playable copy, which is the stored ID.
  const { event, session, approvals } = await linkedFixture(t, { items: [firstId], saved: [song(firstId)] });
  await addRequest(event, relinkedId, { requestedTrackId: firstId });

  // The review list and the pending check agree with the request counts: the copy is on the playlist.
  const lists = await review(event, session);
  assert.deepEqual(lists.pending, [[secondId, 1]]);
  assert.deepEqual(lists.linked, [[firstId, 2]]);
  await assert.rejects(approvals.approve(event.id, session, [relinkedId]), SongRequestsNotPending);

  // With a stale saved tracklist, the live read finds the song and adds no relinked copy.
  const stale = await linkedFixture(t, { items: [firstId], saved: [] });
  await addRequest(stale.event, relinkedId, { requestedTrackId: firstId, createdAt: Timestamp.fromMillis(Date.now() - 5_000) });
  assert.deepEqual(await stale.approvals.approve(stale.event.id, stale.session, [relinkedId]),
    approved(playlist, false, [], [relinkedId]));
  assert.deepEqual(stale.state.adds, []);
  assert.deepEqual((await review(stale.event, stale.session)).linked, [[firstId, 2]]);

  // Two selected IDs of one song add one copy.
  const both = await linkedFixture(t);
  await addRequest(both.event, relinkedId, { requestedTrackId: firstId });
  assert.deepEqual(await both.approvals.approve(both.event.id, both.session, [relinkedId, firstId]),
    approved(playlist, false, [relinkedId], [firstId]));
  assert.deepEqual(both.state.adds, [[relinkedId]]);
  assert.deepEqual((await review(both.event, both.session)).linked, [[relinkedId, 2]]);
});

// Without the reservation, the second approval would also add the track, so wait at most a short while.
test("concurrent approvals add each song once", { timeout: 20_000 }, async (t) => {
  let started;
  let release;
  const adding = new Promise((resolve) => { started = resolve; });
  const gate = new Promise((resolve) => { release = resolve; });
  const { event, session, approvals, state } = await linkedFixture(t, {}, {
    onAdd: async () => { started(); await gate; },
  });

  const first = approvals.approve(event.id, session, [firstId]);
  await adding;
  for (const selection of [[firstId], [secondId]]) {
    await assert.rejects(approvals.approve(event.id, session, selection), (error) => {
      assert.ok(error instanceof PlaylistAddInProgress, String(error));
      assert.ok(error.retryAfter > 60 && error.retryAfter <= playlistAddReservationMs / 1_000);
      return true;
    });
  }
  release();
  assert.deepEqual(await first, approved(playlist, false, [firstId]));
  // The double click arrives after the first approval finished: the song is no longer pending.
  await assert.rejects(approvals.approve(event.id, session, [firstId]), SongRequestsNotPending);
  assert.deepEqual(state.adds, [[firstId]]);

  // Many approvals at once send one add.
  const burst = await linkedFixture(t);
  const results = await Promise.allSettled(
    Array.from({ length: 5 }, () => burst.approvals.approve(burst.event.id, burst.session, [firstId])),
  );
  assert.deepEqual(burst.state.adds, [[firstId]]);
  assert.equal(results.filter(({ status }) => status === "fulfilled").length, 1);
  for (const result of results) {
    if (result.status === "rejected") {
      assert.ok(result.reason instanceof PlaylistAddInProgress || result.reason instanceof SongRequestsNotPending,
        String(result.reason));
    }
  }
});

test("an expired add reservation is taken over after reading the playlist again", async (t) => {
  const { event, session, approvals, state } = await linkedFixture(t, { items: [firstId] });
  await event.update({ spotifyPlaylistAdd: { attemptId: randomUUID(), expiresAt: Timestamp.fromMillis(Date.now() - 1) } });
  // The stalled approval's add did land; the new one sees it.
  assert.deepEqual(await approvals.approve(event.id, session, [firstId, secondId]),
    approved(playlist, false, [secondId], [firstId]));
  assert.deepEqual(state.adds, [[secondId]]);
  assert.equal((await event.get()).get("spotifyPlaylistAdd"), undefined);
});

test("a playlist linked or synced during the approval isn't overwritten", async (t) => {
  const replacement = { id: "replacementPlaylist", name: "Replacement", owner: { id: userId }, items: [] };
  const relinked = await linkedFixture(t, {}, {
    onAdd: async (ids, { state, applyAdd }) => {
      state.playlists.push(replacement);
      await new HostEventPlaylist(config, db, relinked.send).save(relinked.event.id, relinked.session, replacement.id);
      applyAdd();
      return added();
    },
  });
  await assert.rejects(relinked.approvals.approve(relinked.event.id, relinked.session, [firstId]), TracklistChangedAfterAdd);
  const saved = (await relinked.event.get()).data();
  assert.equal(saved.spotifyPlaylist.id, replacement.id);
  assert.equal(saved.spotifyTracklist, undefined, "the new link's tracklist was not written");
  assert.equal(saved.spotifyPlaylistAdd, undefined);
  assert.deepEqual(relinked.remote.items.map(({ id }) => id), [firstId], "the add went to the playlist linked at the start");

  // A sync that publishes first keeps its tracklist; the next approval reads the playlist again.
  const synced = await linkedFixture(t, {}, {
    onAdd: async (ids, { applyAdd }) => {
      applyAdd();
      await new HostEventPlaylist(config, db, synced.send).syncTracklist(synced.event.id, synced.session, playlist.id);
      return added();
    },
  });
  await assert.rejects(synced.approvals.approve(synced.event.id, synced.session, [firstId]), TracklistChangedAfterAdd);
  assert.deepEqual(await savedIds(synced.event), [firstId]);
  assert.equal((await synced.event.get()).get("spotifyPlaylistAdd"), undefined);

  // A link change between the first read and the reservation stops before any write.
  const early = await linkedFixture(t);
  const approval = early.approvals;
  const original = approval.getPlaylistAccess.bind(approval);
  approval.getPlaylistAccess = async (session) => {
    const access = await original(session);
    await early.event.update({ spotifyPlaylistLinkId: randomUUID() });
    return access;
  };
  await assert.rejects(approval.approve(early.event.id, early.session, [firstId]), EventTracklistChanged);
  assert.deepEqual(early.state.adds, []);
});

test("a sync that finishes before the reservation doesn't conflict with the add", async (t) => {
  const { event, session, approvals, send, state } = await linkedFixture(t, { items: [thirdId] });
  const original = approvals.getPlaylistAccess.bind(approvals);
  approvals.getPlaylistAccess = async (current) => {
    const access = await original(current);
    await new HostEventPlaylist(config, db, send).syncTracklist(event.id, session, playlist.id);
    assert.deepEqual(await savedIds(event), [thirdId], "the sync was saved first");
    return access;
  };
  assert.deepEqual(await approvals.approve(event.id, session, [firstId]), approved(playlist, false, [firstId]));
  assert.deepEqual(state.adds, [[firstId]]);
  assert.deepEqual(await savedIds(event), [thirdId, firstId]);
});

/** Ends an unconfirmed add's hold, as if its time had passed. */
const endHold = (event) => event.update({ "spotifyPlaylistAdd.expiresAt": Timestamp.fromMillis(Date.now() - 1) });

/** Checks that an unconfirmed add holds further adds for `playlistAddUnconfirmedHoldMs` from the failure. */
async function expectHeld(event, approvals, session, failedAt, label) {
  const held = (await event.get()).get("spotifyPlaylistAdd");
  assert.equal(held?.unconfirmed, true, label);
  const holdEnd = held.expiresAt.toMillis() - failedAt;
  assert.ok(holdEnd >= playlistAddUnconfirmedHoldMs - 5_000 && holdEnd <= playlistAddUnconfirmedHoldMs + 5_000,
    `${label}: held for ${holdEnd} ms`);
  await assert.rejects(approvals.approve(event.id, session, [firstId]), (error) => {
    assert.ok(error instanceof PlaylistAddInProgress, `${label}: ${error}`);
    assert.equal(error.unconfirmed, true, label);
    assert.ok(error.retryAfter > 30 && error.retryAfter <= playlistAddUnconfirmedHoldMs / 1_000, label);
    return true;
  }, label);
}

test("a failed add leaves the tracks pending, and a retry adds no duplicate", async (t) => {
  const failures = [
    { name: "authorization revoked", status: 401, check: errorCode("spotify_reconnect_required") },
    { name: "playlist no longer writable", status: 403, check: errorCode("playlist_unavailable") },
    { name: "playlist deleted", status: 404, check: errorCode("playlist_unavailable") },
    { name: "rate limited", status: 429, headers: { "retry-after": "9" },
      check: (error) => errorCode("spotify_rate_limited")(error) && error.retryAfter === 9 },
    { name: "Spotify down", status: 503, uncertain: true },
    { name: "unreadable success", status: 201, body: "not json", uncertain: true },
    { name: "timeout", timeout: true, uncertain: true },
  ];
  for (const failure of failures) {
    for (const landed of failure.uncertain ? [false, true] : [false]) {
      let fail = true;
      const { event, session, approvals, state, remote } = await linkedFixture(t, {}, {
        onAdd: (ids, { applyAdd }) => {
          if (!fail) return undefined;
          fail = false;
          // An unknown outcome may still have changed the playlist.
          if (landed) applyAdd();
          if (failure.timeout) throw new globalThis.DOMException("timed out", "TimeoutError");
          return new globalThis.Response(failure.body ?? "{}", { status: failure.status, headers: failure.headers });
        },
      });
      const label = `${failure.name}${landed ? " (landed)" : ""}`;
      if (landed) {
        assert.deepEqual(await approvals.approve(event.id, session, [firstId]), approved(playlist, false, [firstId]), label);
        assert.deepEqual((await review(event, session)).pending, [[secondId, 1]], label);
        assert.deepEqual(await savedIds(event), [firstId], label);
        assert.deepEqual(state.adds, [[firstId]], label);
        assert.equal((await event.get()).get("spotifyPlaylistAdd"), undefined, label);
        continue;
      }
      await assert.rejects(approvals.approve(event.id, session, [firstId]), failure.uncertain
        ? (error) => error instanceof SpotifyPlaylistAddUncertain &&
          error.retryAfter > 30 && error.retryAfter <= playlistAddUnconfirmedHoldMs / 1_000
        : failure.check, label);
      const failedAt = Date.now();
      const lists = await review(event, session);
      assert.deepEqual(lists.pending.map(([id]) => id), [firstId, secondId], label);
      assert.deepEqual(await savedIds(event), [], label);
      if (failure.uncertain) {
        // The add may still land, so retries wait for the hold. The fake has applied it or never will.
        await expectHeld(event, approvals, session, failedAt, label);
        assert.equal(state.adds.length, 1, `${label}: the held retry sent nothing`);
        await endHold(event);
      } else {
        // Spotify refused the add, so nothing can land: retrying is allowed at once.
        assert.equal((await event.get()).get("spotifyPlaylistAdd"), undefined, label);
      }

      const retry = await approvals.approve(event.id, session, [firstId]);
      assert.deepEqual(retry, approved(playlist, false, [firstId]), label);
      assert.deepEqual(remote.items.map(({ id }) => id), [firstId], `${label}: one copy`);
      assert.equal(state.adds.length, 2, label);
      assert.equal((await event.get()).get("spotifyPlaylistAdd"), undefined, label);
    }
  }
});

test("an add that lands after Taal gave up isn't duplicated by an immediate retry", async (t) => {
  // Spotify applies the add 12.5 seconds after receiving it; Taal stops waiting after 10.
  let land;
  const { event, session, approvals, state, remote } = await linkedFixture(t, {}, {
    onAdd: (ids, { applyAdd }) => {
      land = applyAdd;
      throw new globalThis.DOMException("timed out", "TimeoutError");
    },
  });
  await assert.rejects(approvals.approve(event.id, session, [firstId]), SpotifyPlaylistAddUncertain);
  const failedAt = Date.now();

  // The retry comes before the add lands: without the hold it would read an empty playlist and add again.
  await expectHeld(event, approvals, session, failedAt, "immediate retry");
  assert.deepEqual(state.adds, [[firstId]]);
  land();

  // Once the hold ends, the retry reads the landed add and sends nothing.
  await endHold(event);
  assert.deepEqual(await approvals.approve(event.id, session, [firstId]), approved(playlist, false, [], [firstId]));
  assert.deepEqual(state.adds, [[firstId]]);
  assert.deepEqual(remote.items.map(({ id }) => id), [firstId]);
  assert.equal((await event.get()).get("spotifyPlaylistAdd"), undefined);
});

test("a playlist too large to read in time fails before any add, with its own error", async (t) => {
  const realNow = Date.now;
  let skew = 0;
  t.after(() => { Date.now = realNow; });
  Date.now = () => realNow() + skew;
  // Reading the first page takes the whole read budget.
  const { event, session, approvals, state } = await linkedFixture(t, { items: [thirdId] }, {
    onRead: () => { skew += playlistReadBudgetMs + 1_000; },
  });
  // Firestore needs the real clock again by the time the reservation is released.
  const release = approvals.releaseAdd.bind(approvals);
  approvals.releaseAdd = (...args) => { Date.now = realNow; return release(...args); };
  await assert.rejects(approvals.approve(event.id, session, [firstId]), SpotifyPlaylistDeadlineExceeded);
  assert.deepEqual(state.adds, []);
  assert.equal((await event.get()).get("spotifyPlaylistAdd"), undefined, "nothing was sent, so no hold");
  assert.deepEqual((await review(event, session)).pending.map(([id]) => id), [firstId, secondId]);
});

test("a connection made before Taal asked to modify playlists must reconnect before any add", async (t) => {
  const { event, session, approvals, state, connection } = await linkedFixture(t);
  await connection.update({ scopes: ["playlist-read-private", "playlist-read-collaborative"] });
  await assert.rejects(approvals.approve(event.id, session, [firstId]), errorCode("spotify_reconnect_required"));
  assert.equal(state.calls, 0);
  assert.equal((await event.get()).get("spotifyPlaylistAdd"), undefined);
});

test("one account's requests for two IDs of one song count once, and each stays removable", async (t) => {
  const { event, session, approvals } = await linkedFixture(t, { items: [thirdId], saved: [song(thirdId)] });
  // The guest who requested the first track also requested a relinked copy of it.
  const first = (await event.collection("songRequests").where("trackId", "==", firstId).get()).docs[0].data();
  await event.collection("songRequests").doc(`${first.participantId}_${relinkedId}`).create({
    ...first, trackId: relinkedId, requestedTrackId: firstId, track: storedTrack(relinkedId),
    createdAt: Timestamp.fromMillis(first.createdAt.toMillis() + 10),
  });
  const counts = () => new TrackRequestCounts(db).read(event.id, session.uid);

  // Before approval: one pending row of 1, as in the request counts.
  let lists = await review(event, session);
  assert.deepEqual(lists.pending, [[firstId, 1], [secondId, 1]]);
  assert.equal(lists.result.tracks[0].submissions.length, 2);
  assert.deepEqual((await counts()).review.map(({ trackId, requestCount }) => [trackId, requestCount]),
    [[firstId, 1], [secondId, 1]]);

  // After approval: the synced row shows 1 account with both submissions.
  assert.deepEqual(await approvals.approve(event.id, session, [firstId]), approved(playlist, false, [firstId]));
  lists = await review(event, session);
  assert.deepEqual(lists.linked, [[thirdId, 0], [firstId, 1]]);
  assert.deepEqual((await counts()).onPlaylist, [{ trackId: firstId, requestCount: 1 }]);
  const row = lists.result.linked[1];
  assert.equal(row.submissions.length, 2);
  for (const submission of row.submissions) assert.doesNotMatch(JSON.stringify(submission), /participantId/);
});

test("a missing or unowned playlist and a different account fail before any add", async (t) => {
  const deleted = await linkedFixture(t, {}, { onRead: () => new globalThis.Response("{}", { status: 404 }) });
  await assert.rejects(deleted.approvals.approve(deleted.event.id, deleted.session, [firstId]), errorCode("playlist_unavailable"));
  assert.deepEqual(deleted.state.adds, []);

  const unowned = await linkedFixture(t);
  unowned.remote.owner = { id: "someone-else" };
  await assert.rejects(unowned.approvals.approve(unowned.event.id, unowned.session, [firstId]), errorCode("playlist_unavailable"));
  assert.deepEqual(unowned.state.adds, []);

  const reconnected = await linkedFixture(t);
  await reconnected.connection.update({ accountId: "spotify-other-account", connectionId: randomUUID() });
  await assert.rejects(reconnected.approvals.approve(reconnected.event.id, reconnected.session, [firstId]),
    errorCode("playlist_unavailable"));
  assert.equal(reconnected.state.calls, 0);
  for (const { event } of [deleted, unowned, reconnected]) {
    assert.equal((await event.get()).get("spotifyPlaylistAdd"), undefined);
  }
});

test("a submission removed during the approval doesn't stop the add, and the other counts move with the track", async (t) => {
  const removal = await linkedFixture(t, {}, {
    onAdd: async () => {
      const { result } = await review(removal.event, removal.session);
      const row = result.tracks.find(({ track }) => track.id === firstId);
      const [submission] = row.submissions;
      assert.equal(await new HostSongRequests(db).remove(removal.event.id, removal.session.uid, submission.id, submission.version),
        "removed");
    },
  });
  await addRequest(removal.event, firstId);
  assert.deepEqual(await removal.approvals.approve(removal.event.id, removal.session, [firstId]), approved(playlist, false, [firstId]));
  const lists = await review(removal.event, removal.session);
  assert.deepEqual(lists.linked, [[firstId, 1]], "the remaining request counts on the tracklist");
  assert.deepEqual(lists.pending, [[secondId, 1]]);

  // When every submission is gone by the time Spotify confirms, the track is still added and listed with no requests.
  const emptied = await linkedFixture(t, {}, {
    onAdd: () => emptied.event.collection("songRequests").where("trackId", "==", firstId).get()
      .then((snapshot) => Promise.all(snapshot.docs.map((doc) => doc.ref.delete()))).then(() => undefined),
  });
  assert.deepEqual(await emptied.approvals.approve(emptied.event.id, emptied.session, [firstId]), approved(playlist, false, [firstId]));
  assert.deepEqual((await review(emptied.event, emptied.session)).linked, [[firstId, 0]]);
});

test("playlist reads and adds stop at their deadline", async () => {
  const access = { accountId, connectionId: "connection", accessToken: "spotify-access" };
  const { send, state } = spotify({
    pageSize: 1,
    onRead: async () => { await setTimeout(40); },
  });
  state.playlists.push({ ...playlist, owner: { id: userId }, items: Array.from({ length: 50 }, (_, index) => song(String(index).padStart(22, "0"))) });
  const started = Date.now();
  await assert.rejects(readOwnedSpotifyPlaylistTracks(access, playlist.id, send, started + 300), SpotifyPlaylistDeadlineExceeded);
  const elapsed = Date.now() - started;
  assert.ok(elapsed < 400, `stopped after ${elapsed} ms`);
  const calls = state.calls;
  await setTimeout(100);
  assert.equal(state.calls, calls, "no request starts after the deadline");

  await assert.rejects(addSpotifyPlaylistTracks(access, playlist.id, [firstId], send, Date.now() - 1), SpotifyPlaylistDeadlineExceeded);
  assert.deepEqual(state.adds, []);
});

test("an invalid track batch is refused before any request", async () => {
  const { send, state } = spotify({});
  const access = { accountId, connectionId: "connection", accessToken: "token" };
  for (const batch of [[], [firstId, "not a track"], Array(101).fill(firstId)]) {
    await assert.rejects(addSpotifyPlaylistTracks(access, playlist.id, batch, send), RangeError);
  }
  assert.equal(state.calls, 0);
});

test("partial success moves one song with its counts and retries only the missing song", async (t) => {
  const { event, session, approvals, state, remote } = await linkedFixture(t, {}, {
    onAdd: (ids, { playlist, state }) => {
      if (state.adds.length > 1) return;
      playlist.items.push(song(ids[0]));
      throw new globalThis.DOMException("timed out", "TimeoutError");
    },
  });
  await addRequest(event, firstId);
  const result = await approvals.approve(event.id, session, [firstId, secondId]);
  assert.deepEqual(result.added, [firstId]);
  assert.deepEqual(result.remaining, [secondId]);
  assert.ok(result.retryAfter > 0 && result.retryAfter <= 60);
  const lists = await review(event, session);
  assert.deepEqual(lists.linked, [[firstId, 2]]);
  assert.deepEqual(lists.pending, [[secondId, 1]]);
  await assert.rejects(approvals.approve(event.id, session, result.remaining), PlaylistAddInProgress);
  await endHold(event);
  await approvals.approve(event.id, session, result.remaining);
  assert.deepEqual(state.adds, [[firstId, secondId], [secondId]]);
  assert.deepEqual(remote.items.map(({ id }) => id), [firstId, secondId]);
  assert.deepEqual((await review(event, session)).pending, []);
});

test("failed reconciliation preserves the hold and a later retry skips landed tracks", async (t) => {
  let unavailable = false;
  const { event, session, approvals, state } = await linkedFixture(t, {}, {
    onAdd: (ids, { applyAdd }) => {
      applyAdd();
      unavailable = true;
      return new globalThis.Response(null, { status: 503 });
    },
    onRead: () => unavailable ? new globalThis.Response(null, { status: 503 }) : undefined,
  });
  await assert.rejects(approvals.approve(event.id, session, [firstId]), SpotifyPlaylistAddUncertain);
  await expectHeld(event, approvals, session, Date.now(), "failed reconciliation");
  assert.deepEqual(await savedIds(event), []);
  unavailable = false;
  await endHold(event);
  assert.deepEqual(await approvals.approve(event.id, session, [firstId]), approved(playlist, false, [], [firstId]));
  assert.deepEqual(state.adds, [[firstId]]);
});

test("a replacement reservation prevents an old reconciliation from publishing", async (t) => {
  const replacement = { attemptId: randomUUID(), expiresAt: Timestamp.fromMillis(Date.now() + 60_000) };
  const { event, session, approvals } = await linkedFixture(t, {}, {
    onAdd: (ids, { applyAdd }) => {
      applyAdd();
      return new globalThis.Response(null, { status: 503 });
    },
    onRead: async (offset, { state }) => {
      if (state.adds.length) await event.update({ spotifyPlaylistAdd: replacement });
    },
  });
  await assert.rejects(approvals.approve(event.id, session, [firstId]), EventTracklistChanged);
  assert.deepEqual(await savedIds(event), []);
  assert.deepEqual((await event.get()).get("spotifyPlaylistAdd"), replacement);
});

test("a refused retry still syncs songs confirmed before the write", async (t) => {
  const { event, session, approvals, state } = await linkedFixture(t, { items: [firstId] }, {
    onAdd: () => new globalThis.Response(null, { status: 429, headers: { "retry-after": "12" } }),
  });
  await assert.rejects(approvals.approve(event.id, session, [firstId, secondId]),
    { code: "spotify_rate_limited", retryAfter: 12 });
  assert.deepEqual(state.adds, [[secondId]]);
  assert.deepEqual((await review(event, session)).pending, [[secondId, 1]]);
  assert.deepEqual(await savedIds(event), [firstId]);
  assert.equal((await event.get()).get("spotifyPlaylistAdd"), undefined);
  assert.equal((await event.collection("auditEntries").get()).size, 0);
});

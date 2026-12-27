import assert from "node:assert/strict";
import { createHash, randomBytes, randomUUID } from "node:crypto";
import process from "node:process";
import test from "node:test";
import { getFirestore, Timestamp } from "firebase-admin/firestore";
import { eventAccountKey } from "../../src/lib/events/event-participant.ts";
import { readEventListings } from "../../src/lib/events/event-listings.ts";
import { readEventTracklist } from "../../src/lib/events/event-tracklist.ts";
import {
  EventPlaylistUnavailable,
  EventTracklistChanged,
  HostEventPlaylist,
} from "../../src/lib/events/host-event-playlist.ts";
import { getFirebaseAdminApp } from "../../src/lib/firebase/admin.ts";
import { appOrigin, signIn } from "../events/emulator-session.mjs";

process.env.FIREBASE_AUTH_EMULATOR_HOST = "127.0.0.1:9099";
process.env.FIRESTORE_EMULATOR_HOST = "127.0.0.1:8080";
process.env.NEXT_PUBLIC_FIREBASE_PROJECT_ID = "demo-taal";

const db = getFirestore(getFirebaseAdminApp());
const config = { clientId: "test-client", clientSecret: "test-secret", redirectUri: appOrigin + "/api/host/spotify/callback" };
const original = { id: "originalPlaylist", name: "Original playlist" };
const choice = { id: "anotherPlaylist", name: "Another playlist" };
const accountId = "spotify-stable-account";
const userId = "spotify-current-user";

async function fixture(t) {
  const owner = await signIn();
  const sessionKey = createHash("sha256").update(owner.cookie.slice(owner.cookie.indexOf("=") + 1)).digest("hex");
  const approval = db.collection("hostAccounts").doc(owner.uid);
  const connection = db.collection("spotifyConnections").doc(owner.uid);
  const sessionRecord = db.collection("authSessions").doc(sessionKey);
  const event = db.collection("events").doc(`test-${randomUUID()}`);
  t.after(() => Promise.all([db.recursiveDelete(event), approval.delete(), connection.delete(), sessionRecord.delete()]));
  await db.batch()
    .create(approval, {})
    .create(event, { ownerUid: owner.uid, name: "Playlist event", startAt: null, listed: true })
    .create(connection, {
      accountId,
      connectionId: randomUUID(),
      accessToken: "spotify-access",
      refreshToken: "spotify-refresh",
      accessTokenExpiresAt: Timestamp.fromMillis(Date.now() + 3_600_000),
      scopes: ["playlist-read-private", "playlist-read-collaborative", "playlist-modify-private", "playlist-modify-public"],
    })
    .commit();
  return { owner, approval, connection, sessionRecord, event, session: { uid: owner.uid, sessionKey } };
}

function spotify(read) {
  return async (url, options) => {
    assert.equal(url.origin, "https://api.spotify.com");
    assert.equal(options.method ?? "GET", "GET");
    assert.equal(options.headers.authorization, "Bearer spotify-access");
    if (url.pathname === "/v1/me") {
      return globalThis.Response.json({ account_id: accountId, id: userId });
    }
    return read(url);
  };
}

function owns(playlist) {
  return { ...playlist, owner: { id: userId }, items: { total: 5 } };
}

function trackPage(tracks, next = null) {
  return globalThis.Response.json({
    items: tracks.map(({ id, name, artists }) => ({
      item: { type: "track", id, name, artists: artists.map((name) => ({ name })) },
    })),
    next,
  });
}

function syncService(readItems) {
  return new HostEventPlaylist(config, db, spotify((url) => {
    const [, , , id, resource] = url.pathname.split("/");
    const playlist = [original, choice].find((playlist) => playlist.id === id);
    assert.ok(playlist, url.pathname);
    return resource === "items"
      ? readItems(id, Number(url.searchParams.get("offset")))
      : globalThis.Response.json({ ...owns(playlist), snapshot_id: "snapshot" });
  }));
}

const firstTrack = { id: "first", name: "First track", artists: ["Lead artist", "Featured artist"] };
const addedTrack = { id: "added", name: "Added track", artists: ["Another artist"] };

function request(event, account, options = {}, query = "") {
  return fetch(`${appOrigin}/api/host/events/${event.id}/spotify-playlist${query}`, {
    ...options,
    headers: { ...(account && { cookie: account.cookie }), ...options.headers },
  });
}

function patch(playlistId) {
  return {
    method: "PATCH",
    headers: { origin: appOrigin, "content-type": "application/json" },
    body: JSON.stringify({ playlistId }),
  };
}

function refresh(playlistId) {
  return { ...patch(playlistId), method: "POST" };
}

async function expectError(response, status, code) {
  assert.equal(response.status, status, await response.clone().text());
  assert.equal(response.headers.get("cache-control"), "no-store");
  assert.equal((await response.json()).code, code);
}

test("only the approved event owner can read or save a playlist over HTTP", async (t) => {
  const { owner, approval, connection, event } = await fixture(t);
  const [guest, other] = await Promise.all([signIn(), signIn()]);
  const otherApproval = db.collection("hostAccounts").doc(other.uid);
  t.after(() => otherApproval.delete());
  await otherApproval.create({});

  await expectError(await request(event), 401, "sign_in_required");
  await expectError(await request(event, null, patch(choice.id)), 401, "sign_in_required");
  for (const account of [guest, other]) {
    await expectError(await request(event, account), 404, "event_unavailable");
    await expectError(await request(event, account, patch(choice.id)), 404, "event_unavailable");
  }
  await expectError(await request(event, owner, {}, "?offset=0&offset=1"), 400, "invalid_input");
  await expectError(await request(event, owner, patch("../playlist")), 400, "invalid_input");
  await expectError(await request(event, owner, {
    ...patch(choice.id),
    body: JSON.stringify({ playlistId: choice.id, name: "Spoofed" }),
  }), 400, "invalid_input");
  await expectError(await request(event, owner, { ...patch(choice.id), headers: { origin: appOrigin } }),
    415, "invalid_content_type");
  const crossOrigin = patch(choice.id);
  crossOrigin.headers.origin = "https://example.test";
  await expectError(await request(event, owner, crossOrigin), 403, "invalid_origin");

  await event.update({ spotifyPlaylist: { ...original, accountId } });
  await connection.delete();
  const response = await request(event, owner);
  assert.equal(response.status, 200, await response.clone().text());
  assert.equal(response.headers.get("cache-control"), "no-store");
  const { savedPlaylist, choices, warning } = await response.json();
  assert.deepEqual(savedPlaylist, original);
  assert.equal(choices, null);
  assert.equal(warning.code, "spotify_reconnect_required");
  await expectError(await request(event, owner, patch(choice.id)), 409, "spotify_reconnect_required");
  assert.deepEqual((await event.get()).get("spotifyPlaylist"), { ...original, accountId });

  await approval.delete();
  await expectError(await request(event, owner), 403, "host_approval_required");
  await expectError(await request(event, owner, patch(choice.id)), 403, "host_approval_required");
});

test("tracklist HTTP access is owner-only and refresh failures preserve the last tracklist", async (t) => {
  const { owner, approval, connection, event, session } = await fixture(t);
  const service = syncService(() => trackPage([firstTrack]));
  await expectError(await request(event, owner, refresh(original.id)), 409, "playlist_unavailable");
  await service.save(event.id, session, original.id);
  await service.syncTracklist(event.id, session, original.id);
  await connection.delete();

  const guest = await signIn();
  await event.collection("participants").doc(eventAccountKey(guest.uid))
    .create({ membershipStatus: "active", rsvpStatus: "confirmed", blockedAt: null });
  const other = await signIn();
  const otherApproval = db.collection("hostAccounts").doc(other.uid);
  await otherApproval.create({});
  t.after(() => otherApproval.delete());
  await expectError(await request(event, null, refresh(original.id)), 401, "sign_in_required");
  for (const account of [guest, other]) {
    await expectError(await request(event, account), 404, "event_unavailable");
    await expectError(await request(event, account, refresh(original.id)), 404, "event_unavailable");
  }

  await expectError(await request(event, owner, {
    ...refresh(original.id), headers: { origin: "https://example.test", "content-type": "application/json" },
  }), 403, "invalid_origin");
  await expectError(await request(event, owner, {
    ...refresh(original.id), headers: { origin: appOrigin },
  }), 415, "invalid_content_type");
  await expectError(await request(event, owner, refresh("../invalid")), 400, "invalid_input");
  await expectError(await request(event, owner, refresh(choice.id)), 409, "tracklist_changed");
  await expectError(await request(event, owner, refresh(original.id)), 409, "spotify_reconnect_required");

  const cached = await request(event, owner);
  assert.equal(cached.status, 200, await cached.clone().text());
  assert.equal(cached.headers.get("cache-control"), "no-store");
  assert.deepEqual(await cached.json(), {
    savedPlaylist: original,
    tracklist: [firstTrack],
    choices: null,
    warning: { code: "spotify_reconnect_required", message: "Connect or reconnect Spotify to manage this playlist." },
  });
  await approval.delete();
  await expectError(await request(event, owner), 403, "host_approval_required");
  await expectError(await request(event, owner, refresh(original.id)), 403, "host_approval_required");
});

test("saving an owned playlist persists the selection and keeps guest responses private", async (t) => {
  const { event, session } = await fixture(t);
  const service = new HostEventPlaylist(config, db, spotify((url) => {
    if (url.pathname === "/v1/me/playlists") {
      return globalThis.Response.json({ items: [owns(choice)], next: null });
    }
    assert.equal(url.pathname, `/v1/playlists/${choice.id}`);
    return globalThis.Response.json(owns(choice));
  }));
  assert.equal((await service.read(event.id, session)).savedPlaylist, null);
  assert.deepEqual(await service.save(event.id, session, choice.id), choice);
  assert.deepEqual(await service.save(event.id, session, choice.id), choice);
  assert.deepEqual((await event.get()).get("spotifyPlaylist"), { ...choice, accountId });
  assert.equal((await event.collection("auditEntries").get()).size, 1);
  assert.deepEqual(await service.read(event.id, session), {
    eventName: "Playlist event",
    savedPlaylist: choice,
    choices: { playlists: [choice], nextOffset: null },
    tracklist: null,
    warning: null,
  });

  await syncService(() => trackPage([firstTrack])).syncTracklist(event.id, session, choice.id);
  const guest = await signIn();
  const listing = (await readEventListings(guest, session.uid)).find(({ eventId }) => eventId === event.id);
  assert.deepEqual(listing, { eventId: event.id, name: "Playlist event" });
  const preview = () => fetch(`${appOrigin}/api/events/${event.id}`, { headers: { cookie: guest.cookie } });
  const locked = await preview();
  assert.equal(locked.status, 200, await locked.clone().text());
  assert.deepEqual(await locked.json(), { role: "preview", ...listing });
  await event.collection("participants").doc(eventAccountKey(guest.uid))
    .create({ membershipStatus: "active", rsvpStatus: "confirmed", blockedAt: null });
  const confirmed = await preview();
  assert.equal(confirmed.status, 200, await confirmed.clone().text());
  assert.deepEqual(await confirmed.json(), {
    name: "Playlist event", role: "guest", rsvpStatus: "confirmed", details: { startAt: null }, songRequestsOpen: true,
  });
});

test("an unavailable saved playlist remains visible while the owner can choose a replacement", async (t) => {
  const { event, session } = await fixture(t);
  await event.update({ spotifyPlaylist: { ...original, accountId } });
  const service = new HostEventPlaylist(config, db, spotify((url) => {
    if (url.pathname === "/v1/me/playlists") {
      return globalThis.Response.json({ items: [owns(choice)], next: null });
    }
    if (url.pathname === `/v1/playlists/${choice.id}`) {
      return globalThis.Response.json(owns(choice));
    }
    return new globalThis.Response(null, { status: 404 });
  }));
  assert.deepEqual(await service.read(event.id, session), {
    eventName: "Playlist event",
    savedPlaylist: original,
    choices: { playlists: [choice], nextOffset: null },
    tracklist: null,
    warning: "playlist_unavailable",
  });
  await assert.rejects(service.save(event.id, session, original.id), { code: "playlist_unavailable" });
  assert.deepEqual((await event.get()).get("spotifyPlaylist"), { ...original, accountId });
  assert.deepEqual(await service.save(event.id, session, choice.id), choice);
});

test("the dashboard links to an owner-only picker that shows the saved playlist when disconnected", async (t) => {
  const { owner, connection, event } = await fixture(t);
  const guest = await signIn();
  const path = `/host/events/${event.id}/spotify-playlist`;
  await event.update({ spotifyPlaylist: { ...original, accountId } });
  await connection.delete();

  const dashboard = await fetch(appOrigin + "/host/events", { headers: { cookie: owner.cookie } });
  assert.equal(dashboard.status, 200);
  const dashboardHtml = await dashboard.text();
  assert.ok(dashboardHtml.includes(`href="${path}"`));
  assert.match(dashboardHtml, /Manage Spotify playlist for Playlist event/);

  const picker = await fetch(appOrigin + path, { headers: { cookie: owner.cookie } });
  assert.equal(picker.status, 200);
  const pickerHtml = await picker.text();
  assert.match(pickerHtml, /Linked playlist/);
  assert.match(pickerHtml, /Original playlist/);
  assert.match(pickerHtml, /Connect or reconnect Spotify to manage this playlist/);
  assert.match(pickerHtml, /Refresh tracklist/);
  assert.match(pickerHtml, /Tracklist unavailable/);
  assert.match(pickerHtml, /href="\/host\/events#host-spotify-title"/);
  assert.doesNotMatch(pickerHtml, /spotify-stable-account|spotify-access|spotify-refresh/);

  const guestPicker = await fetch(appOrigin + path, { headers: { cookie: guest.cookie } });
  assert.equal(guestPicker.status, 404);
  assert.doesNotMatch(await guestPicker.text(), /Original playlist/);
});

test("saving rechecks ownership, approval, session and Spotify connection after the Spotify read", async (t) => {
  for (const [change, expected] of [
    [({ event }) => event.update({ ownerUid: "different-owner" }), EventPlaylistUnavailable],
    [({ approval }) => approval.delete(), { code: "host_approval_required" }],
    [({ sessionRecord }) => sessionRecord.delete(), { code: "sign_in_required" }],
    [({ connection }) => connection.update({ connectionId: randomUUID() }), { code: "spotify_unavailable" }],
  ]) {
    const records = await fixture(t);
    const { event, session } = records;
    await event.update({ spotifyPlaylist: { ...original, accountId } });
    const service = new HostEventPlaylist(config, db, spotify(async () => {
      await change(records);
      return globalThis.Response.json(owns(choice));
    }));
    await assert.rejects(service.save(event.id, session, choice.id), expected);
    assert.deepEqual((await event.get()).get("spotifyPlaylist"), { ...original, accountId });
    assert.equal((await event.collection("auditEntries").get()).size, 0);
  }
});

test("tracklist sync preserves the last successful result and distinguishes unavailable from empty", async (t) => {
  const { event, session, connection } = await fixture(t);
  const grant = (await connection.get()).data();
  let tracks = [firstTrack];
  let errorOnSecondPage = true;
  const itemsUrl = `https://api.spotify.com/v1/playlists/${original.id}/items`;
  const service = syncService((id, offset) => {
    assert.equal(id, original.id);
    if (!errorOnSecondPage) return trackPage(tracks);
    return offset === 0
      ? trackPage(tracks, `${itemsUrl}?offset=50`)
      : new globalThis.Response(null, { status: 503 });
  });

  await assert.rejects(service.syncTracklist(event.id, session, original.id), { code: "playlist_unavailable" });
  await event.update({ spotifyPlaylist: { ...original, accountId } }); // A link saved before tracklist support.
  await assert.rejects(service.syncTracklist(event.id, session, original.id), { code: "spotify_unavailable" });
  assert.equal(await readEventTracklist(event.id, db), null);

  errorOnSecondPage = false;
  assert.deepEqual(await service.syncTracklist(event.id, session, original.id), tracks);
  assert.deepEqual(await readEventTracklist(event.id, db), [firstTrack]);

  tracks = [addedTrack];
  errorOnSecondPage = true;
  await assert.rejects(service.syncTracklist(event.id, session, original.id), { code: "spotify_unavailable" });
  await connection.delete();
  await assert.rejects(service.syncTracklist(event.id, session, original.id), { code: "spotify_reconnect_required" });
  assert.deepEqual(await readEventTracklist(event.id, db), [firstTrack]);

  await connection.create(grant);
  errorOnSecondPage = false;
  assert.deepEqual(await service.syncTracklist(event.id, session, original.id), [addedTrack]);
  assert.deepEqual(await readEventTracklist(event.id, db), [addedTrack]);
  tracks = [];
  assert.deepEqual(await service.syncTracklist(event.id, session, original.id), []);
  assert.deepEqual(await readEventTracklist(event.id, db), []);
});

test("tracklist chunks are read in playlist order and removed when no longer needed", async (t) => {
  const { event, session } = await fixture(t);
  let tracks = Array.from({ length: 250 }, (_, index) => ({
    id: `track${index}`,
    name: randomBytes(1024).toString("hex"),
    artists: ["Artist"],
  }));
  const service = syncService((id, offset) => {
    const next = offset + 50;
    const url = `https://api.spotify.com/v1/playlists/${id}/items?offset=${next}`;
    return trackPage(tracks.slice(offset, next), next < tracks.length ? url : null);
  });
  await service.save(event.id, session, original.id);
  await service.syncTracklist(event.id, session, original.id);
  const parts = event.collection("tracklistParts");
  assert.ok((await parts.get()).size > 1);
  assert.deepEqual(await readEventTracklist(event.id, db), tracks);

  await service.save(event.id, session, original.id);
  assert.deepEqual(await readEventTracklist(event.id, db), tracks);
  tracks = [addedTrack];
  await service.syncTracklist(event.id, session, original.id);
  assert.equal((await parts.get()).size, 1);
  assert.deepEqual(await readEventTracklist(event.id, db), tracks);

  await service.save(event.id, session, choice.id);
  assert.equal((await parts.get()).size, 0);
  assert.equal(await readEventTracklist(event.id, db), null);
});

test("an in-flight sync cannot overwrite a newer sync or publish after the event is relinked", async (t) => {
  const { event, session } = await fixture(t);
  const fresh = syncService(() => trackPage([addedTrack]));
  await fresh.save(event.id, session, original.id);

  const superseded = syncService(async () => {
    await fresh.syncTracklist(event.id, session, original.id);
    return trackPage([firstTrack]);
  });
  await assert.rejects(superseded.syncTracklist(event.id, session, original.id), EventTracklistChanged);
  assert.deepEqual(await readEventTracklist(event.id, db), [addedTrack]);

  const relinked = syncService(async () => {
    await fresh.save(event.id, session, choice.id);
    assert.equal(await readEventTracklist(event.id, db), null);
    await fresh.syncTracklist(event.id, session, choice.id);
    return trackPage([firstTrack]);
  });
  await assert.rejects(relinked.syncTracklist(event.id, session, original.id), EventTracklistChanged);
  assert.deepEqual(await readEventTracklist(event.id, db), [addedTrack]);

  await fresh.save(event.id, session, original.id);
  const relinkedBack = syncService(async () => {
    await fresh.save(event.id, session, choice.id);
    await fresh.save(event.id, session, original.id);
    return trackPage([firstTrack]);
  });
  await assert.rejects(relinkedBack.syncTracklist(event.id, session, original.id), EventTracklistChanged);
  assert.equal(await readEventTracklist(event.id, db), null);
});

test("tracklist sync rechecks host approval, session, and Spotify connection before publishing", async (t) => {
  for (const [change, expected] of [
    [({ event }) => event.update({ ownerUid: "different-owner" }), EventPlaylistUnavailable],
    [({ approval }) => approval.delete(), { code: "host_approval_required" }],
    [({ sessionRecord }) => sessionRecord.delete(), { code: "sign_in_required" }],
    [({ connection }) => connection.update({ connectionId: randomUUID() }), { code: "spotify_unavailable" }],
  ]) {
    const records = await fixture(t);
    const { event, session } = records;
    const service = syncService(() => trackPage([firstTrack]));
    await service.save(event.id, session, original.id);
    await service.syncTracklist(event.id, session, original.id);
    const interrupted = syncService(async () => {
      await change(records);
      return trackPage([addedTrack]);
    });
    await assert.rejects(interrupted.syncTracklist(event.id, session, original.id), expected);
    assert.deepEqual(await readEventTracklist(event.id, db), [firstTrack]);
  }
});

async function approvalFixture(t) {
  const records = await fixture(t);
  const { event, session, connection } = records;
  const service = syncService(() => trackPage([]));
  await service.save(event.id, session, original.id);
  await service.syncTracklist(event.id, session, original.id);
  const saved = await event.get();
  const target = {
    playlistId: original.id,
    linkId: saved.get("spotifyPlaylistLinkId"),
    revision: saved.get("spotifyTracklist.revision"),
    connectionId: (await connection.get()).get("connectionId"),
  };
  const reconcile = (readItems) => syncService(readItems).reconcileApproval(
    event.id, session, target, [firstTrack.id, addedTrack.id],
  );
  return { ...records, service, target, reconcile };
}

test("only one concurrent reconciliation publishes and returns the remaining selection", async (t) => {
  const { event, reconcile, target } = await approvalFixture(t);
  const stale = reconcile(async () => {
    const result = await reconcile(() => trackPage([addedTrack, addedTrack]));
    assert.deepEqual(result.confirmedTrackIds, [addedTrack.id]);
    assert.deepEqual(result.remainingTrackIds, [firstTrack.id]);
    assert.notEqual(result.revision, target.revision);
    assert.equal((await event.get()).get("spotifyTracklist.revision"), result.revision);
    return trackPage([firstTrack]);
  });
  await assert.rejects(stale, EventTracklistChanged);
  assert.deepEqual(await readEventTracklist(event.id, db), [addedTrack]);
});

test("approval reconciliation rejects a stale target before reading Spotify", async (t) => {
  const { event, session, service, reconcile, target } = await approvalFixture(t);
  await service.save(event.id, session, choice.id);
  await service.save(event.id, session, original.id);
  await service.syncTracklist(event.id, session, original.id);
  // Isolate the link check even when the caller has the latest revision.
  target.revision = (await event.get()).get("spotifyTracklist.revision");
  await assert.rejects(reconcile(() => assert.fail("stale link")), EventTracklistChanged);
  assert.deepEqual(await readEventTracklist(event.id, db), []);
});

test("approval reconciliation rejects a changed Spotify connection", async (t) => {
  const { event, connection, reconcile } = await approvalFixture(t);
  await assert.rejects(reconcile(async () => {
    await connection.update({ connectionId: randomUUID() });
    return trackPage([firstTrack]);
  }), { code: "spotify_unavailable" });
  assert.deepEqual(await readEventTracklist(event.id, db), []);
  let reads = 0;
  await assert.rejects(reconcile(() => {
    reads++;
    return trackPage([]);
  }), { code: "spotify_unavailable" });
  assert.equal(reads, 0);
});

test("an in-flight approval cannot replace a newly linked playlist", async (t) => {
  const { event, session, service, reconcile } = await approvalFixture(t);
  await assert.rejects(reconcile(async () => {
    await service.save(event.id, session, choice.id);
    await service.syncTracklist(event.id, session, choice.id);
    return trackPage([firstTrack]);
  }), EventTracklistChanged);
  assert.deepEqual(await readEventTracklist(event.id, db), []);
});

test("event closure stops in-flight and future sync while preserving the Spotify link", async (t) => {
  const { event, session } = await fixture(t);
  const service = syncService(() => trackPage([firstTrack]));
  await service.save(event.id, session, original.id);
  await service.syncTracklist(event.id, session, original.id);
  const before = await event.get();

  const interrupted = syncService(async () => {
    await event.update({ closedAt: Timestamp.now() });
    return trackPage([addedTrack]);
  });
  await assert.rejects(interrupted.syncTracklist(event.id, session, original.id), EventPlaylistUnavailable);

  const closed = new HostEventPlaylist(config, db, () => assert.fail("closed event contacted Spotify"));
  await assert.rejects(closed.syncTracklist(event.id, session, original.id), EventPlaylistUnavailable);
  const after = await event.get();
  assert.deepEqual(after.get("spotifyPlaylist"), before.get("spotifyPlaylist"));
  assert.deepEqual(after.get("spotifyTracklist"), before.get("spotifyTracklist"));
  assert.equal(await readEventTracklist(event.id, db), null);
});

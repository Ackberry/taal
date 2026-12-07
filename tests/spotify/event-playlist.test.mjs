import assert from "node:assert/strict";
import { createHash, randomUUID } from "node:crypto";
import process from "node:process";
import test from "node:test";
import { getFirestore, Timestamp } from "firebase-admin/firestore";
import { eventAccountKey } from "../../src/lib/events/event-participant.ts";
import { readEventListings } from "../../src/lib/events/event-listings.ts";
import { EventPlaylistUnavailable, HostEventPlaylist } from "../../src/lib/events/host-event-playlist.ts";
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
    warning: null,
  });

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
    name: "Playlist event", role: "guest", rsvpStatus: "confirmed", details: { startAt: null },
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
  assert.match(pickerHtml, /Connect or reconnect Spotify to choose a playlist/);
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

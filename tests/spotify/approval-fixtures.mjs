// Shared fixtures for the song request approval suites. Not a test file: the `test:spotify` glob skips it.
import assert from "node:assert/strict";
import { createHash, randomUUID } from "node:crypto";
import process from "node:process";
import { getFirestore, Timestamp } from "firebase-admin/firestore";
import { eventAccountKey } from "../../src/lib/events/event-participant.ts";
import { HostSongRequestApproval } from "../../src/lib/events/host-song-request-approval.ts";
import { HostSongRequests } from "../../src/lib/events/host-song-requests.ts";
import { getFirebaseAdminApp } from "../../src/lib/firebase/admin.ts";
import { SpotifyPlaylistError } from "../../src/lib/spotify/client.ts";
import { appOrigin, signIn } from "../events/emulator-session.mjs";

process.env.FIREBASE_AUTH_EMULATOR_HOST = "127.0.0.1:9099";
process.env.FIRESTORE_EMULATOR_HOST = "127.0.0.1:8080";
process.env.NEXT_PUBLIC_FIREBASE_PROJECT_ID = "demo-taal";

export const db = getFirestore(getFirebaseAdminApp());
export const config = { clientId: "test-client", clientSecret: "test-secret", redirectUri: appOrigin + "/api/host/spotify/callback" };
export const accountId = "spotify-stable-account";
export const userId = "spotify-current-user";
export const eventName = "Approval event";
export const firstId = "4uLU6hMCjMI75M1A2tKUQC";
export const secondId = "7ouMYWpwJ422jRcDASZB7P";
export const unrequestedId = "1111111111111111111111";

export function storedTrack(id) {
  return {
    id, name: `Song ${id.slice(0, 4)}`, artists: ["First artist"], album: "Album", imageUrl: null, durationMs: null,
    url: `https://open.spotify.com/track/${id}`,
  };
}

export async function fixture(t, fields = {}) {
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
 * Each playlist's `items` holds its tracks, `{ id, name, artists }`. `adds` records the track IDs of each add
 * request. `onAdd` runs before an add is applied and can return a response instead; `applyAdd` then applies it.
 * `onRead` runs before each page of items is read. Item pages hold `pageSize` tracks.
 */
export function spotify({ onCreate, onAdd, onRead, pageSize = 50 } = {}) {
  const state = { account: accountId, creates: [], lists: 0, playlists: [], calls: 0, adds: [] };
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
    const playlist = state.playlists.find(({ id }) => url.pathname.startsWith(`/v1/playlists/${id}`));
    assert.ok(playlist, `${method} ${url.pathname}`);
    playlist.items ??= [];
    if (url.pathname.endsWith("/items") && method === "POST") {
      const ids = JSON.parse(options.body).uris.map((uri) => uri.replace("spotify:track:", ""));
      state.adds.push(ids);
      const applyAdd = () => playlist.items.push(...ids.map((id) => ({ id, name: `Song ${id.slice(0, 4)}`, artists: ["First artist"] })));
      const custom = await onAdd?.(ids, { playlist, state, applyAdd });
      if (custom) return custom;
      applyAdd();
      return globalThis.Response.json({ snapshot_id: `snapshot-${playlist.items.length}` }, { status: 201 });
    }
    assert.equal(method, "GET");
    if (url.pathname.endsWith("/items")) {
      const offset = Number(url.searchParams.get("offset") ?? 0);
      const custom = await onRead?.(offset, { playlist, state });
      if (custom) return custom;
      const page = playlist.items.slice(offset, offset + pageSize);
      const next = offset + pageSize < playlist.items.length ? new globalThis.URL(url) : null;
      next?.searchParams.set("offset", String(offset + pageSize));
      return globalThis.Response.json({
        items: page.map(({ id, name, artists }) => ({
          item: { type: "track", id, name, artists: artists.map((artist) => ({ name: artist })) },
        })),
        next: next?.href ?? null,
      });
    }
    return globalThis.Response.json({ ...playlist, snapshot_id: `snapshot-${playlist.items.length}` });
  };
  return { state, send, approvals: new HostSongRequestApproval(config, db, send) };
}

export async function expectPending(event, ownerUid, ids = [firstId, secondId]) {
  const review = await new HostSongRequests(db).review(event.id, ownerUid);
  assert.equal(review.status, "ready");
  assert.deepEqual(review.tracks.map(({ track }) => track.id), ids);
  assert.equal((await event.collection("songRequests").count().get()).data().count, 2);
}

export async function expectUnlinked(event) {
  const saved = (await event.get()).data();
  assert.equal(saved.spotifyPlaylist, undefined);
  assert.equal(saved.spotifyTracklist, undefined);
  assert.notEqual(saved.spotifyPlaylistCreation?.active, true, "a failed attempt released its reservation");
}

export function approved(playlist, created, added, alreadyPresent = []) {
  return { playlist, created, added, alreadyPresent };
}

export function errorCode(code) {
  return (error) => error instanceof SpotifyPlaylistError && error.code === code;
}


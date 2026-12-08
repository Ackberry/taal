import assert from "node:assert/strict";
import test from "node:test";
import { getOwnedSpotifyPlaylist, listOwnedSpotifyPlaylists } from "../../src/lib/spotify/playlists.ts";

const access = { accountId: "stable-account", connectionId: "connection", accessToken: "token" };
const profile = { account_id: access.accountId, id: "current-spotify-user" };

function playlist(id, name, ownerId = profile.id) {
  return { id, name, owner: { id: ownerId } };
}

function withProfile(readPlaylist) {
  return async (url, options) => {
    assert.equal(url.origin, "https://api.spotify.com");
    assert.equal(options.headers.authorization, "Bearer token");
    assert.equal(options.cache, "no-store");
    assert.equal(options.redirect, "error");
    assert.equal(options.method ?? "GET", "GET");
    return url.pathname === "/v1/me" ? globalThis.Response.json(profile) : readPlaylist(url);
  };
}

test("playlist pages omit followed playlists and retain the cursor for later owned choices", async () => {
  const send = withProfile(async (url) => {
    assert.equal(url.pathname, "/v1/me/playlists");
    assert.equal(url.searchParams.get("limit"), "50");
    if (url.searchParams.get("offset") === "0") {
      return globalThis.Response.json({
        items: [{ ...playlist("followed", "Followed playlist", "another-user"), collaborative: true }],
        next: "https://api.spotify.com/v1/me/playlists?offset=50&limit=50",
      });
    }
    assert.equal(url.searchParams.get("offset"), "50");
    return globalThis.Response.json({
      items: [playlist("owned", "Owned playlist")],
      next: null,
    });
  });

  const firstPage = await listOwnedSpotifyPlaylists(access, 0, send);
  assert.deepEqual(firstPage, { playlists: [], nextOffset: 50 });
  assert.deepEqual(await listOwnedSpotifyPlaylists(access, firstPage.nextOffset, send), {
    playlists: [{ id: "owned", name: "Owned playlist" }],
    nextOffset: null,
  });
});

test("playlist pagination rejects links outside the playlist endpoint and repeated offsets", async () => {
  for (const next of ["https://example.test/v1/me/playlists?offset=50", "https://api.spotify.com/v1/me/playlists?offset=0"]) {
    await assert.rejects(listOwnedSpotifyPlaylists(access, 0, withProfile(async () => globalThis.Response.json({
      items: [],
      next,
    }))), { code: "spotify_unavailable" });
  }
});

test("a fresh playlist read verifies ownership using the current Spotify user ID", async () => {
  const send = withProfile(async (url) => {
    assert.equal(url.pathname, "/v1/playlists/chosen");
    assert.equal(url.searchParams.get("fields"), "id,name,owner(id)");
    return globalThis.Response.json(playlist("chosen", "Chosen playlist"));
  });
  assert.deepEqual(await getOwnedSpotifyPlaylist(access, "chosen", send), { id: "chosen", name: "Chosen playlist" });

  const anotherOwner = withProfile(async () => globalThis.Response.json(playlist("chosen", "Another playlist", "stable-account")));
  await assert.rejects(getOwnedSpotifyPlaylist(access, "chosen", anotherOwner), { code: "playlist_unavailable" });
  await assert.rejects(getOwnedSpotifyPlaylist(access, "../chosen"), { code: "playlist_unavailable" });
});

test("playlist reads distinguish a lost connection, an unavailable playlist, and a temporary Spotify failure", async () => {
  const unauthenticated = async () => new globalThis.Response(null, { status: 401 });
  await assert.rejects(listOwnedSpotifyPlaylists(access, 0, unauthenticated), { code: "spotify_reconnect_required" });
  const differentAccount = async () => globalThis.Response.json({ ...profile, account_id: "different-account" });
  await assert.rejects(getOwnedSpotifyPlaylist(access, "chosen", differentAccount), { code: "spotify_reconnect_required" });

  for (const [status, code] of [[403, "playlist_unavailable"], [404, "playlist_unavailable"], [429, "spotify_unavailable"]]) {
    const send = withProfile(async () => new globalThis.Response(null, { status }));
    await assert.rejects(getOwnedSpotifyPlaylist(access, "chosen", send), { code });
  }
});

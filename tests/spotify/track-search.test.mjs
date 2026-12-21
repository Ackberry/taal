import assert from "node:assert/strict";
import { Buffer } from "node:buffer";
import test from "node:test";
import { SpotifyAppTokens } from "../../src/lib/spotify/app-token.ts";
import { parseTrackSearchQuery, searchSpotifyTracks } from "../../src/lib/spotify/search.ts";
import { readSpotifyTrack } from "../../src/lib/spotify/track.ts";

const credentials = { clientId: "test-client", clientSecret: "test-secret" };

function catalogTrack(id, overrides = {}) {
  return {
    type: "track",
    id,
    name: `Song ${id}`,
    is_local: false,
    duration_ms: 201_000,
    artists: [{ name: "First artist" }, { name: "Second artist" }],
    album: {
      name: "Album",
      images: [
        { url: "https://i.scdn.co/image/large", width: 640 },
        { url: "https://i.scdn.co/image/medium", width: 300 },
        { url: "https://i.scdn.co/image/small", width: 64 },
      ],
    },
    ...overrides,
  };
}

function spotify(search) {
  const calls = { token: 0, search: 0 };
  const send = async (url, options) => {
    if (url.origin === "https://accounts.spotify.com") {
      calls.token += 1;
      assert.equal(url.pathname, "/api/token");
      assert.equal(options.body.get("grant_type"), "client_credentials");
      assert.equal(options.headers.authorization, `Basic ${Buffer.from("test-client:test-secret").toString("base64")}`);
      return globalThis.Response.json({ access_token: `app-token-${calls.token}`, token_type: "Bearer", expires_in: 3600 });
    }
    calls.search += 1;
    assert.equal(url.origin, "https://api.spotify.com");
    assert.equal(url.pathname, "/v1/search");
    assert.equal(url.searchParams.get("type"), "track");
    assert.equal(url.searchParams.get("limit"), "10");
    return search(url, options);
  };
  return { send, calls };
}

test("the track mapper keeps display fields and builds the Spotify link from the ID", () => {
  const id = "4uLU6hMCjMI75M1A2tKUQC";
  assert.deepEqual(readSpotifyTrack(catalogTrack(id)), {
    id,
    name: `Song ${id}`,
    artists: ["First artist", "Second artist"],
    album: "Album",
    imageUrl: "https://i.scdn.co/image/small",
    durationMs: 201_000,
    url: `https://open.spotify.com/track/${id}`,
  });
  assert.equal(readSpotifyTrack(catalogTrack(id, { is_local: true })), null);
  assert.equal(readSpotifyTrack(catalogTrack(id, { type: "episode" })), null);
  assert.equal(readSpotifyTrack(catalogTrack("../track")), null);
  assert.equal(readSpotifyTrack(catalogTrack(id, {
    album: { name: "Album", images: [{ url: "https://example.test/cover.jpg", width: 64 }] },
  })).imageUrl, null);
});

test("search queries are trimmed, collapsed, and bounded", () => {
  assert.equal(parseTrackSearchQuery("  dancing\t queen "), "dancing queen");
  assert.equal(parseTrackSearchQuery("   "), null);
  assert.equal(parseTrackSearchQuery("a".repeat(101)), null);
  assert.equal(parseTrackSearchQuery("song\u0000"), null);
  assert.equal(parseTrackSearchQuery(undefined), null);
});

test("search uses one cached app token, skips unusable items, and returns at most ten tracks", async () => {
  const ids = Array.from({ length: 10 }, (_, index) => `track${String(index).padStart(17, "0")}`);
  const { send, calls } = spotify(async (url, options) => {
    assert.equal(options.headers.authorization, "Bearer app-token-1");
    assert.equal(url.searchParams.get("q"), "query");
    return globalThis.Response.json({ tracks: { items: [null, ...ids.map((id) => catalogTrack(id)), catalogTrack(ids[0])] } });
  });
  const tokens = new SpotifyAppTokens(send);

  const tracks = await searchSpotifyTracks(credentials, "query", tokens, send);
  assert.deepEqual(tracks.map(({ id }) => id), ids);
  await searchSpotifyTracks(credentials, "query", tokens, send);
  assert.deepEqual(calls, { token: 1, search: 2 });
});

test("empty results differ from a failed search, and a rejected app token is replaced once", async () => {
  const empty = spotify(async () => globalThis.Response.json({ tracks: { items: [] } }));
  assert.deepEqual(await searchSpotifyTracks(credentials, "nothing", new SpotifyAppTokens(empty.send), empty.send), []);

  for (const status of [429, 500]) {
    const failing = spotify(async () => new globalThis.Response(null, { status }));
    await assert.rejects(searchSpotifyTracks(credentials, "query", new SpotifyAppTokens(failing.send), failing.send),
      { code: "spotify_unavailable" });
  }

  const rejected = spotify(async (_url, options) => options.headers.authorization === "Bearer app-token-1"
    ? new globalThis.Response(null, { status: 401 })
    : globalThis.Response.json({ tracks: { items: [] } }));
  assert.deepEqual(await searchSpotifyTracks(credentials, "query", new SpotifyAppTokens(rejected.send), rejected.send), []);
  assert.deepEqual(rejected.calls, { token: 2, search: 2 });

  const alwaysRejected = spotify(async () => new globalThis.Response(null, { status: 401 }));
  await assert.rejects(
    searchSpotifyTracks(credentials, "query", new SpotifyAppTokens(alwaysRejected.send), alwaysRejected.send),
    { code: "spotify_unavailable" },
  );
  assert.deepEqual(alwaysRejected.calls, { token: 2, search: 2 });

  const tokenFailure = spotify(async () => assert.fail("Search must wait for a token"));
  const failingTokens = new SpotifyAppTokens(async () => new globalThis.Response(null, { status: 400 }));
  await assert.rejects(searchSpotifyTracks(credentials, "query", failingTokens, tokenFailure.send), { code: "spotify_unavailable" });
});

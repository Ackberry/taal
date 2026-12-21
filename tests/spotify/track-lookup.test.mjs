import assert from "node:assert/strict";
import test from "node:test";
import { SpotifyAppTokens, SpotifyCatalogError } from "../../src/lib/spotify/app-token.ts";
import { getSpotifyTrack } from "../../src/lib/spotify/track-lookup.ts";

const credentials = { clientId: "test-client", clientSecret: "test-secret" };
const id = "4uLU6hMCjMI75M1A2tKUQC";

function catalogTrack(overrides = {}) {
  return {
    type: "track",
    id,
    name: "Song",
    artists: [{ name: "First artist" }, { name: "Second artist" }],
    album: { name: "Album", images: [{ url: "https://i.scdn.co/image/small", width: 64 }] },
    duration_ms: 201_000,
    external_urls: { spotify: "https://evil.test/" },
    ...overrides,
  };
}

function spotify(lookup) {
  const calls = { token: 0, track: 0 };
  const send = async (url, options) => {
    if (url.origin === "https://accounts.spotify.com") {
      calls.token += 1;
      return globalThis.Response.json({ access_token: `app-token-${calls.token}`, token_type: "Bearer", expires_in: 3600 });
    }
    calls.track += 1;
    assert.equal(url.href, `https://api.spotify.com/v1/tracks/${id}`);
    assert.equal(options.redirect, "error");
    return lookup(options);
  };
  return { send, calls };
}

test("a track link resolves to the shared track shape with the link built from the ID", async () => {
  const { send, calls } = spotify(() => globalThis.Response.json(catalogTrack()));
  assert.deepEqual(await getSpotifyTrack(credentials, id, new SpotifyAppTokens(send), send), {
    id,
    name: "Song",
    artists: ["First artist", "Second artist"],
    album: "Album",
    imageUrl: "https://i.scdn.co/image/small",
    durationMs: 201_000,
    url: `https://open.spotify.com/track/${id}`,
  });
  assert.deepEqual(calls, { token: 1, track: 1 });
});

test("unknown, unplayable, mismatched, and non-track results are unavailable", async () => {
  for (const lookup of [
    () => globalThis.Response.json({ error: { status: 404 } }, { status: 404 }),
    () => globalThis.Response.json({ error: { status: 400 } }, { status: 400 }),
    () => globalThis.Response.json(catalogTrack({ is_playable: false })),
    () => globalThis.Response.json(catalogTrack({ type: "episode" })),
    () => globalThis.Response.json(catalogTrack({ is_local: true })),
    () => globalThis.Response.json(catalogTrack({ id: "0000000000000000000000" })),
    () => globalThis.Response.json(null),
  ]) {
    const { send } = spotify(lookup);
    assert.equal(await getSpotifyTrack(credentials, id, new SpotifyAppTokens(send), send), null);
  }
});

test("invalid IDs never reach Spotify", async () => {
  const send = async () => assert.fail("no request");
  for (const value of ["", "short", `${id}/../search`, `${id}x`]) {
    assert.equal(await getSpotifyTrack(credentials, value, new SpotifyAppTokens(send), send), null);
  }
});

test("Spotify failures throw, and a rejected token is retried once", async () => {
  for (const lookup of [
    () => new globalThis.Response("busy", { status: 429 }),
    () => new globalThis.Response("down", { status: 500 }),
    () => new globalThis.Response("not json", { status: 200 }),
    () => { throw new TypeError("network"); },
  ]) {
    const { send } = spotify(lookup);
    await assert.rejects(getSpotifyTrack(credentials, id, new SpotifyAppTokens(send), send), SpotifyCatalogError);
  }

  let rejected = 0;
  const retried = spotify((options) => {
    if (options.headers.authorization === "Bearer app-token-1") {
      rejected += 1;
      return new globalThis.Response(null, { status: 401 });
    }
    return globalThis.Response.json(catalogTrack());
  });
  assert.equal((await getSpotifyTrack(credentials, id, new SpotifyAppTokens(retried.send), retried.send))?.id, id);
  assert.deepEqual([rejected, retried.calls.token, retried.calls.track], [1, 2, 2]);

  const alwaysRejected = spotify(() => new globalThis.Response(null, { status: 401 }));
  await assert.rejects(
    getSpotifyTrack(credentials, id, new SpotifyAppTokens(alwaysRejected.send), alwaysRejected.send),
    SpotifyCatalogError,
  );
  assert.deepEqual(alwaysRejected.calls, { token: 2, track: 2 });
});

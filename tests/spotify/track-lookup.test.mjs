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
    assert.equal(url.href, `https://api.spotify.com/v1/tracks/${id}?market=US`);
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

test("unknown, unplayable, and non-track results are unavailable", async () => {
  for (const lookup of [
    () => globalThis.Response.json({ error: { status: 404 } }, { status: 404 }),
    () => globalThis.Response.json({ error: { status: 400 } }, { status: 400 }),
    () => globalThis.Response.json(catalogTrack({ is_playable: false })),
    () => globalThis.Response.json(catalogTrack({ type: "episode" })),
    () => globalThis.Response.json(catalogTrack({ is_local: true })),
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

test("a relinked playable copy is accepted with or without linked_from", async () => {
  const relinkedId = "1111111111111111111111";
  // Spotify's February 2026 changes list linked_from as removed, so a copy may arrive without it.
  for (const extra of [{}, { linked_from: { id } }, { linked_from: null }, { linked_from: {} }, { is_playable: true }]) {
    const relinked = spotify(() => globalThis.Response.json(catalogTrack({ id: relinkedId, ...extra })));
    const track = await getSpotifyTrack(credentials, id, new SpotifyAppTokens(relinked.send), relinked.send);
    assert.equal(track?.id, relinkedId, JSON.stringify(extra));
    assert.equal(track.url, `https://open.spotify.com/track/${relinkedId}`);
  }

  // A link that names another requested ID contradicts this lookup, so the copy is refused.
  for (const linkedFrom of [{ id: "2222222222222222222222" }, { id: id.toLowerCase() }]) {
    const other = spotify(() => globalThis.Response.json(catalogTrack({ id: relinkedId, linked_from: linkedFrom })));
    assert.equal(await getSpotifyTrack(credentials, id, new SpotifyAppTokens(other.send), other.send), null,
      JSON.stringify(linkedFrom));
  }

  // Relinking never rescues an unplayable, non-track, local, or malformed answer.
  for (const extra of [{ is_playable: false }, { type: "episode" }, { is_local: true }, { id: "short" }, { name: 7 }]) {
    const refused = spotify(() => globalThis.Response.json(catalogTrack({ id: relinkedId, ...extra })));
    assert.equal(await getSpotifyTrack(credentials, id, new SpotifyAppTokens(refused.send), refused.send), null,
      JSON.stringify(extra));
  }
  // A playable flag of true or missing keeps the track.
  const playable = spotify(() => globalThis.Response.json(catalogTrack({ is_playable: true })));
  assert.equal((await getSpotifyTrack(credentials, id, new SpotifyAppTokens(playable.send), playable.send))?.id, id);
});

test("rate limits and server errors throw after one lookup, even with a playable copy in the body", async () => {
  const copy = catalogTrack({ id: "1111111111111111111111" });
  for (const status of [403, 429, 500, 502, 503, 504]) {
    const { send, calls } = spotify(() => globalThis.Response.json(copy, { status, headers: { "retry-after": "1" } }));
    await assert.rejects(getSpotifyTrack(credentials, id, new SpotifyAppTokens(send), send), SpotifyCatalogError, String(status));
    assert.deepEqual(calls, { token: 1, track: 1 }, String(status));
  }
  const missing = spotify(() => globalThis.Response.json(copy, { status: 404 }));
  assert.equal(await getSpotifyTrack(credentials, id, new SpotifyAppTokens(missing.send), missing.send), null);
});

test("malformed answers never become a track", async () => {
  const relinkedId = "1111111111111111111111";
  for (const body of [{}, [], "track", 7, true, [catalogTrack({ id: relinkedId })], { track: catalogTrack({ id: relinkedId }) },
    ...[{ id: null }, { id: `${relinkedId}1` }, { name: " " }, { artists: null }, { artists: [null] }, { type: undefined }]
      .map((extra) => catalogTrack({ id: relinkedId, ...extra }))]) {
    const { send } = spotify(() => globalThis.Response.json(body));
    assert.equal(await getSpotifyTrack(credentials, id, new SpotifyAppTokens(send), send), null, JSON.stringify(body));
  }
  const cutOff = JSON.stringify(catalogTrack({ id: relinkedId })).slice(0, -5);
  const { send } = spotify(() => new globalThis.Response(cutOff, { status: 200 }));
  await assert.rejects(getSpotifyTrack(credentials, id, new SpotifyAppTokens(send), send), SpotifyCatalogError);
});

test("track lookups send only the app token to the Spotify API and never leak it in errors", async () => {
  const requests = [];
  const send = async (url, options) => {
    requests.push({ url: url.href, options });
    if (url.origin === "https://accounts.spotify.com") {
      return globalThis.Response.json({ access_token: "secret-app-token", token_type: "Bearer", expires_in: 3600 });
    }
    return new globalThis.Response("secret-app-token test-secret", { status: 502 });
  };
  const error = await getSpotifyTrack(credentials, id, new SpotifyAppTokens(send), send).catch((caught) => caught);
  assert.ok(error instanceof SpotifyCatalogError);
  assert.equal(error.code, "spotify_unavailable");
  for (const text of [error.message, String(error.stack), JSON.stringify(error)]) {
    for (const secret of ["secret-app-token", "test-secret", "test-client", "Bearer"]) {
      assert.equal(text.includes(secret), false, `${secret} in ${text}`);
    }
  }
  const lookup = requests.find((request) => request.url.startsWith("https://api.spotify.com/"));
  assert.equal(lookup.url, `https://api.spotify.com/v1/tracks/${id}?market=US`);
  assert.equal(lookup.options.headers.authorization, "Bearer secret-app-token");
  assert.equal(lookup.options.redirect, "error");
  assert.deepEqual(requests.map((request) => new globalThis.URL(request.url).origin),
    ["https://accounts.spotify.com", "https://api.spotify.com"]);
});

test("catalog requests refuse any origin other than the Spotify API", async () => {
  const { requestSpotifyCatalog } = await import("../../src/lib/spotify/catalog.ts");
  const send = async () => assert.fail("no request");
  for (const href of ["https://open.spotify.com/track/x", "https://evil.test/v1/tracks/x", "http://api.spotify.com/v1/tracks/x",
    "https://api.spotify.com:8443/v1/tracks/x", "https://api.spotify.com.evil.test/v1/tracks/x"]) {
    await assert.rejects(requestSpotifyCatalog(credentials, new globalThis.URL(href), new SpotifyAppTokens(send), send),
      SpotifyCatalogError, href);
  }
});

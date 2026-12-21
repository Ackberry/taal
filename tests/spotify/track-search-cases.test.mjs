import assert from "node:assert/strict";
import test from "node:test";
import { SpotifyAppTokens } from "../../src/lib/spotify/app-token.ts";
import { parseTrackSearchQuery, searchSpotifyTracks } from "../../src/lib/spotify/search.ts";
import { isSpotifyTrackId, readSpotifyTrack } from "../../src/lib/spotify/track.ts";

const credentials = { clientId: "test-client", clientSecret: "test-secret" };
const id = "4uLU6hMCjMI75M1A2tKUQC";

function catalogTrack(trackId = id, overrides = {}) {
  return {
    type: "track",
    id: trackId,
    name: "Song",
    is_local: false,
    duration_ms: 201_000,
    artists: [{ name: "Artist" }],
    album: { name: "Album", images: [] },
    ...overrides,
  };
}

function trackId(index) {
  return `track${String(index).padStart(17, "0")}`;
}

function tokenResponse(accessToken, expiresIn = 3600) {
  return globalThis.Response.json({ access_token: accessToken, token_type: "Bearer", expires_in: expiresIn });
}

/** Fake Spotify: counts token and search requests and records search URLs and auth headers. */
function spotify(search, { token = (count) => tokenResponse(`app-token-${count}`) } = {}) {
  const calls = { token: 0, search: 0, urls: [], authorizations: [] };
  const send = async (url, options) => {
    if (url.origin === "https://accounts.spotify.com") {
      calls.token += 1;
      return token(calls.token);
    }
    calls.search += 1;
    calls.urls.push(url);
    calls.authorizations.push(options.headers.authorization);
    return search(url, options, calls);
  };
  return { send, calls };
}

function searchWith(fake) {
  return searchSpotifyTracks(credentials, "query", new SpotifyAppTokens(fake.send), fake.send);
}

test("the track mapper rejects episodes, local files, bad IDs, blank names, and bad artist lists", () => {
  assert.equal(readSpotifyTrack(null), null);
  assert.equal(readSpotifyTrack("track"), null);
  assert.equal(readSpotifyTrack(catalogTrack(id, { type: "episode" })), null);
  assert.equal(readSpotifyTrack(catalogTrack(id, { type: undefined })), null);
  assert.equal(readSpotifyTrack(catalogTrack(id, { is_local: true })), null);
  for (const badId of [null, 42, "", "short", `${id}x`, "4uLU6hMCjMI75M1A2tKUQ!", "4uLU6hMCjMI75M1A2tKU/C"]) {
    assert.equal(readSpotifyTrack(catalogTrack(badId)), null, String(badId));
  }
  for (const name of [undefined, null, "", "   ", 7]) {
    assert.equal(readSpotifyTrack(catalogTrack(id, { name })), null, String(name));
  }
  for (const artists of [undefined, null, "Artist", [{ name: 7 }], [{}], [null], ["Artist"]]) {
    assert.equal(readSpotifyTrack(catalogTrack(id, { artists })), null, JSON.stringify(artists));
  }
  assert.ok(isSpotifyTrackId(id));
  assert.equal(isSpotifyTrackId(`${id}\n`), false);
});

test("the track mapper keeps blank-free artist names and tolerates missing optional fields", () => {
  assert.deepEqual(readSpotifyTrack(catalogTrack(id, { artists: [{ name: " " }, { name: "Artist" }] })).artists, ["Artist"]);
  assert.deepEqual(readSpotifyTrack(catalogTrack(id, { artists: [] })).artists, []);

  const bare = readSpotifyTrack({ type: "track", id, name: "Song", artists: [{ name: "Artist" }] });
  assert.deepEqual(bare, {
    id, name: "Song", artists: ["Artist"], album: null, imageUrl: null, durationMs: null,
    url: `https://open.spotify.com/track/${id}`,
  });
  for (const duration_ms of [-1, 1.5, "201000", Number.NaN, Number.MAX_SAFE_INTEGER + 1]) {
    assert.equal(readSpotifyTrack(catalogTrack(id, { duration_ms })).durationMs, null, String(duration_ms));
  }
  assert.equal(readSpotifyTrack(catalogTrack(id, { duration_ms: 0 })).durationMs, 0);
  for (const album of [null, "Album", { name: "  " }, { name: 5 }]) {
    assert.equal(readSpotifyTrack(catalogTrack(id, { album })).album, null, JSON.stringify(album));
  }
});

test("the track mapper links to Spotify by ID and ignores an external URL from the payload", () => {
  const track = readSpotifyTrack(catalogTrack(id, {
    external_urls: { spotify: "https://example.test/phish" },
    href: "https://example.test/api",
    uri: "spotify:track:other",
  }));
  assert.equal(track.url, `https://open.spotify.com/track/${id}`);
  assert.deepEqual(Object.keys(track).sort(), ["album", "artists", "durationMs", "id", "imageUrl", "name", "url"]);
});

test("album art comes only from Spotify's HTTPS CDNs and prefers the smallest image of at least 64px", () => {
  const imageUrl = (images) => readSpotifyTrack(catalogTrack(id, { album: { name: "Album", images } })).imageUrl;

  assert.equal(imageUrl([
    { url: "https://i.scdn.co/image/640", width: 640 },
    { url: "https://i.scdn.co/image/300", width: 300 },
    { url: "https://i.scdn.co/image/64", width: 64 },
  ]), "https://i.scdn.co/image/64");
  assert.equal(imageUrl([
    { url: "https://i.scdn.co/image/32", width: 32 },
    { url: "https://i.scdn.co/image/48", width: 48 },
  ]), "https://i.scdn.co/image/48");
  assert.equal(imageUrl([
    { url: "https://i.scdn.co/image/300", width: 300 },
    { url: "https://i.scdn.co/image/40", width: 40 },
  ]), "https://i.scdn.co/image/300");
  assert.equal(imageUrl([{ url: "https://mosaic.scdn.co/640/abc", width: 640 }]), "https://mosaic.scdn.co/640/abc");
  assert.equal(imageUrl([{ url: "https://image-cdn-ak.spotifycdn.com/image/abc", width: null }]),
    "https://image-cdn-ak.spotifycdn.com/image/abc");

  for (const url of [
    "http://i.scdn.co/image/plain",
    "https://example.test/cover.jpg",
    "https://scdn.co.example.test/cover.jpg",
    "https://evilscdn.co/cover.jpg",
    "https://i.scdn.co@example.test/cover.jpg",
    "javascript:alert(1)",
    "not a url",
    42,
  ]) {
    assert.equal(imageUrl([{ url, width: 64 }]), null, String(url));
  }
  assert.equal(imageUrl([null, { url: "https://example.test/a", width: 64 }, { url: "https://i.scdn.co/image/ok", width: 300 }]),
    "https://i.scdn.co/image/ok");
  assert.equal(imageUrl("https://i.scdn.co/image/x"), null);
  assert.equal(imageUrl(undefined), null);
});

test("search queries are normalized, bounded to 100 characters, and refuse control and format characters", () => {
  assert.equal(parseTrackSearchQuery(""), null);
  assert.equal(parseTrackSearchQuery(" \t\n\r "), null);
  assert.equal(parseTrackSearchQuery(null), null);
  assert.equal(parseTrackSearchQuery(["song"]), null);
  assert.equal(parseTrackSearchQuery("a".repeat(100)), "a".repeat(100));
  assert.equal(parseTrackSearchQuery(` ${"a".repeat(100)}   `), "a".repeat(100));
  assert.equal(parseTrackSearchQuery("a".repeat(101)), null);
  assert.equal(parseTrackSearchQuery("line\nbreak  song"), "line break song");
  assert.equal(parseTrackSearchQuery("non\u00a0breaking"), "non breaking");
  // NFC normalization joins a combining accent with its base letter.
  assert.equal(parseTrackSearchQuery("Beyonce\u0301"), "Beyonc\u00e9");
  for (const value of ["bell\u0007", "del\u007f", "c1\u0085x", "zero\u200bwidth", "bidi\u202eabc", "soft\u00adhyphen", "tag\u{e0041}"]) {
    assert.equal(parseTrackSearchQuery(value), null, JSON.stringify(value));
  }
  assert.equal(parseTrackSearchQuery("Sigur Rós ✨"), "Sigur Rós ✨");
});

test("search asks Spotify for ten tracks of type track and sends the query unchanged", async () => {
  const fake = spotify(async () => globalThis.Response.json({ tracks: { items: [] } }));
  await searchSpotifyTracks(credentials, "AC/DC & friends?#=", new SpotifyAppTokens(fake.send), fake.send);
  const [url] = fake.calls.urls;
  assert.equal(url.origin + url.pathname, "https://api.spotify.com/v1/search");
  assert.deepEqual([...url.searchParams.keys()].sort(), ["limit", "q", "type"]);
  assert.equal(url.searchParams.get("type"), "track");
  assert.equal(url.searchParams.get("limit"), "10");
  assert.equal(url.searchParams.get("q"), "AC/DC & friends?#=");
  assert.deepEqual(fake.calls.authorizations, ["Bearer app-token-1"]);
});

test("search caps results at ten, drops null and invalid items, and removes duplicates in Spotify's order", async () => {
  const items = [
    null,
    catalogTrack(trackId(0)),
    { type: "episode", id: trackId(99), name: "Episode", artists: [] },
    catalogTrack(trackId(1)),
    catalogTrack(trackId(0), { name: "Duplicate" }),
    ...Array.from({ length: 12 }, (_, index) => catalogTrack(trackId(index + 2))),
  ];
  const fake = spotify(async () => globalThis.Response.json({ tracks: { items } }));
  const tracks = await searchWith(fake);
  assert.deepEqual(tracks.map((track) => track.id), Array.from({ length: 10 }, (_, index) => trackId(index)));
  assert.equal(tracks[0].name, "Song");
});

test("an empty search returns an empty list, while malformed bodies are failures", async () => {
  for (const body of [{ tracks: { items: [] } }, { tracks: { items: [null, { type: "episode" }] } }]) {
    assert.deepEqual(await searchWith(spotify(async () => globalThis.Response.json(body))), []);
  }
  for (const response of [
    () => new globalThis.Response("not json", { status: 200 }),
    () => globalThis.Response.json({}),
    () => globalThis.Response.json({ tracks: { items: "none" } }),
    () => globalThis.Response.json(null),
  ]) {
    await assert.rejects(searchWith(spotify(async () => response())), { code: "spotify_unavailable" });
  }
});

test("Spotify errors, rate limits, and network failures become spotify_unavailable without retrying", async () => {
  for (const status of [400, 403, 404, 429, 500, 502, 503]) {
    const fake = spotify(async () => new globalThis.Response(JSON.stringify({ error: { status } }), { status }));
    await assert.rejects(searchWith(fake), { name: "Error", code: "spotify_unavailable" }, String(status));
    assert.deepEqual([fake.calls.token, fake.calls.search], [1, 1], String(status));
  }
  const offline = spotify(async () => { throw new TypeError("fetch failed: secret app-token-1"); });
  await assert.rejects(searchWith(offline), (error) => {
    assert.equal(error.code, "spotify_unavailable");
    assert.equal(error.message, "spotify_unavailable");
    assert.equal(error.cause, undefined);
    return true;
  });
});

test("a rejected app token is invalidated and retried once with a fresh token", async () => {
  const recovered = spotify(async (_url, options) => options.headers.authorization === "Bearer app-token-1"
    ? new globalThis.Response(null, { status: 401 })
    : globalThis.Response.json({ tracks: { items: [catalogTrack()] } }));
  const tokens = new SpotifyAppTokens(recovered.send);
  assert.deepEqual((await searchSpotifyTracks(credentials, "query", tokens, recovered.send)).map((track) => track.id), [id]);
  assert.deepEqual(recovered.calls.authorizations, ["Bearer app-token-1", "Bearer app-token-2"]);
  // The fresh token is cached for the next search.
  await searchSpotifyTracks(credentials, "query", tokens, recovered.send);
  assert.deepEqual([recovered.calls.token, recovered.calls.search], [2, 3]);

  const rejectedThenDown = spotify(async (_url, _options, calls) => new globalThis.Response(null, {
    status: calls.search === 1 ? 401 : 500,
  }));
  await assert.rejects(searchWith(rejectedThenDown), { code: "spotify_unavailable" });
  assert.deepEqual([rejectedThenDown.calls.token, rejectedThenDown.calls.search], [2, 2]);

  const alwaysRejected = spotify(async () => new globalThis.Response(null, { status: 401 }));
  const rejectedTokens = new SpotifyAppTokens(alwaysRejected.send);
  await assert.rejects(searchSpotifyTracks(credentials, "query", rejectedTokens, alwaysRejected.send),
    { code: "spotify_unavailable" });
  assert.deepEqual([alwaysRejected.calls.token, alwaysRejected.calls.search], [2, 2]);
  // The second rejected token is dropped too, so the next search starts with a new one.
  await assert.rejects(searchSpotifyTracks(credentials, "query", rejectedTokens, alwaysRejected.send));
  assert.equal(alwaysRejected.calls.authorizations[2], "Bearer app-token-3");
});

test("search errors never carry the client secret or an access token", async () => {
  const leaks = ["test-secret", "app-token-", "test-client", "Bearer", "Basic"];
  const failures = [
    spotify(async () => new globalThis.Response("app-token-1 test-secret", { status: 500 })),
    spotify(async () => new globalThis.Response(null, { status: 401 })),
    spotify(async () => { throw new Error("test-secret app-token-1"); }),
    spotify(async () => globalThis.Response.json({}), {
      token: () => new globalThis.Response(JSON.stringify({ error: "invalid_client", secret: "test-secret" }), { status: 400 }),
    }),
    spotify(async () => globalThis.Response.json({}), { token: async () => { throw new Error("test-secret"); } }),
  ];
  for (const fake of failures) {
    await assert.rejects(searchWith(fake), (error) => {
      const serialized = `${error.message} ${error.stack} ${JSON.stringify(error)} ${String(error.cause ?? "")}`;
      for (const leak of leaks) assert.equal(serialized.includes(leak), false, `${leak} in ${serialized}`);
      return true;
    });
  }
});

test("app tokens are cached, refreshed before expiry, shared between concurrent calls, and invalidated", async (t) => {
  const tokenFetches = [];
  const send = async (url, options) => {
    tokenFetches.push(options.body.get("grant_type"));
    return tokenResponse(`token-${tokenFetches.length}`, 3600);
  };
  const tokens = new SpotifyAppTokens(send);

  const concurrent = await Promise.all(Array.from({ length: 5 }, () => tokens.get(credentials)));
  assert.deepEqual(concurrent, Array(5).fill("token-1"));
  assert.deepEqual(tokenFetches, ["client_credentials"]);
  assert.equal(await tokens.get(credentials), "token-1");

  tokens.invalidate("someone-else");
  assert.equal(await tokens.get(credentials), "token-1");
  tokens.invalidate("token-1");
  assert.equal(await tokens.get(credentials), "token-2");

  // A different client ID never reuses the cached token.
  assert.equal(await tokens.get({ clientId: "rotated", clientSecret: "new" }), "token-3");

  t.mock.timers.enable({ apis: ["Date"], now: Date.now() });
  const timed = new SpotifyAppTokens(async () => tokenResponse(`timed-${Date.now()}`, 120));
  const first = await timed.get(credentials);
  t.mock.timers.tick(59_000);
  assert.equal(await timed.get(credentials), first, "still fresh 61s before expiry");
  t.mock.timers.tick(1_001);
  assert.notEqual(await timed.get(credentials), first, "refreshed inside the 60s margin");
});

test("a failed token request is not cached and concurrent callers all see the failure", async () => {
  let attempts = 0;
  const tokens = new SpotifyAppTokens(async () => {
    attempts += 1;
    return attempts === 1 ? new globalThis.Response(null, { status: 503 }) : tokenResponse("recovered");
  });
  const results = await Promise.allSettled([tokens.get(credentials), tokens.get(credentials)]);
  assert.deepEqual(results.map((result) => result.status), ["rejected", "rejected"]);
  assert.equal(results[0].reason.code, "spotify_unavailable");
  assert.equal(attempts, 1);
  assert.equal(await tokens.get(credentials), "recovered");

  for (const body of [
    { access_token: "", token_type: "Bearer", expires_in: 3600 },
    { access_token: "x", token_type: "mac", expires_in: 3600 },
    { access_token: "x", token_type: "Bearer", expires_in: 0 },
    { access_token: "x", token_type: "Bearer", expires_in: "3600" },
  ]) {
    const bad = new SpotifyAppTokens(async () => globalThis.Response.json(body));
    await assert.rejects(bad.get(credentials), { code: "spotify_unavailable" }, JSON.stringify(body));
  }
});

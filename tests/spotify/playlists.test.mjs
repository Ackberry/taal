import assert from "node:assert/strict";
import test from "node:test";
import {
  getOwnedSpotifyPlaylist,
  listOwnedSpotifyPlaylists,
  readOwnedSpotifyPlaylistTracks,
  reconcileSpotifyApproval,
  removeOwnedSpotifyPlaylist,
} from "../../src/lib/spotify/playlists.ts";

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

const itemPath = "/v1/playlists/chosen/items";
const nextItemPage = `https://api.spotify.com${itemPath}?offset=50&limit=50`;

function track(id, name, artists) {
  return { item: { type: "track", id, name, artists: artists.map((artist) => ({ name: artist })) } };
}

function withPlaylistItems(readItems, readSnapshot = () => "snapshot") {
  return withProfile(async (url) => {
    if (url.pathname === "/v1/playlists/chosen") {
      assert.equal(url.searchParams.get("fields"), "id,owner(id),snapshot_id");
      return globalThis.Response.json({ id: "chosen", owner: { id: profile.id }, snapshot_id: readSnapshot() });
    }
    assert.equal(url.pathname, itemPath);
    assert.equal(url.searchParams.get("limit"), "50");
    assert.equal(url.searchParams.get("fields"), "next,items(is_local,item(type,id,uri,name,artists(name)))");
    return readItems(Number(url.searchParams.get("offset")));
  });
}

test("playlist item reads collect every page, preserving track order and all artist names", async () => {
  const first = track("first", "First song", ["Lead artist", "Featured artist"]);
  const local = {
    is_local: true,
    item: { ...track(null, "Local song", ["Local artist"]).item, uri: "spotify:local:Artist:Album:Song:123" },
  };
  const offsets = [];
  const send = withPlaylistItems((offset) => {
    offsets.push(offset);
    if (offset === 0) {
      return globalThis.Response.json({
        items: [first, { item: null }, { item: { type: "episode" } }, local],
        next: nextItemPage,
      });
    }
    return globalThis.Response.json({
      items: [first, track("second", "Second song", ["Another artist"])],
      next: null,
    });
  });

  assert.deepEqual(await readOwnedSpotifyPlaylistTracks(access, "chosen", send), [
    { id: "first", name: "First song", artists: ["Lead artist", "Featured artist"] },
    { id: local.item.uri, name: "Local song", artists: ["Local artist"] },
    { id: "second", name: "Second song", artists: ["Another artist"] },
  ]);
  assert.deepEqual(offsets, [0, 50]);
});

test("an empty playlist reads successfully", async () => {
  const send = withPlaylistItems(() => globalThis.Response.json({ items: [], next: null }));
  assert.deepEqual(await readOwnedSpotifyPlaylistTracks(access, "chosen", send), []);
});

test("partial approval keeps the whole playlist and retries only missing selections in order", async () => {
  const added = track("added", "Added", ["Artist"]);
  const existing = track("existing", "Existing", ["Artist"]);
  const send = withPlaylistItems((offset) => globalThis.Response.json(offset === 0
    ? { items: [existing], next: nextItemPage }
    : { items: [added, added], next: null }));

  const selected = ["second", "added", "first", "added", "second"];
  assert.deepEqual(await reconcileSpotifyApproval(access, "chosen", selected, send), {
    tracks: [
      { id: "existing", name: "Existing", artists: ["Artist"] },
      { id: "added", name: "Added", artists: ["Artist"] },
    ],
    confirmedTrackIds: ["added"],
    remainingTrackIds: ["second", "first"],
  });
});

test("a fresh read after a lost response skips every track Spotify accepted", async () => {
  const items = [];
  const send = withPlaylistItems(() => globalThis.Response.json({ items, next: null }));
  const selected = ["first", "second"];
  const before = await reconcileSpotifyApproval(access, "chosen", selected, send);
  assert.deepEqual(before.remainingTrackIds, selected);

  items.push(track("second", "Second", ["Artist"]), track("first", "First", ["Artist"]));
  const after = await reconcileSpotifyApproval(access, "chosen", selected, send);
  assert.deepEqual(after.confirmedTrackIds, selected);
  assert.deepEqual(after.remainingTrackIds, []);
});

test("reconciliation refuses to infer missing tracks from a failed or changing playlist read", async () => {
  const failed = withPlaylistItems((offset) => offset === 0
    ? globalThis.Response.json({ items: [track("first", "First", ["Artist"])], next: nextItemPage })
    : new globalThis.Response(null, { status: 503 }));
  let snapshot = 0;
  const changed = withPlaylistItems(
    () => globalThis.Response.json({ items: [], next: null }),
    () => String(++snapshot),
  );
  for (const send of [failed, changed]) {
    await assert.rejects(reconcileSpotifyApproval(access, "chosen", ["first", "second"], send), {
      code: "spotify_unavailable",
    });
  }
});

test("playlist item reads reject the entire read when a later page fails or is malformed", async () => {
  const failures = [
    [() => new globalThis.Response(null, { status: 401 }), "spotify_reconnect_required"],
    [() => new globalThis.Response(null, { status: 404 }), "playlist_unavailable"],
    [() => new globalThis.Response(null, { status: 429 }), "spotify_unavailable"],
    [() => globalThis.Response.json({ next: null }), "spotify_unavailable"],
    [() => globalThis.Response.json({ items: [{ item: { type: "track" } }], next: null }), "spotify_unavailable"],
  ];
  for (const [lastPage, code] of failures) {
    const send = withPlaylistItems((offset) => offset === 0
      ? globalThis.Response.json({ items: [track("first", "First song", ["Artist"])], next: nextItemPage })
      : lastPage());
    await assert.rejects(readOwnedSpotifyPlaylistTracks(access, "chosen", send), { code });
  }
});

test("playlist item pagination rejects foreign origins, other playlist paths, and repeated offsets", async () => {
  const invalidLinks = [
    `https://example.test${itemPath}?offset=50`,
    "https://api.spotify.com/v1/playlists/another/items?offset=50",
    `https://api.spotify.com${itemPath}?offset=0`,
  ];
  for (const next of invalidLinks) {
    const offsets = [];
    const send = withPlaylistItems((offset) => {
      offsets.push(offset);
      return globalThis.Response.json({ items: [], next });
    });
    await assert.rejects(readOwnedSpotifyPlaylistTracks(access, "chosen", send), { code: "spotify_unavailable" });
    assert.deepEqual(offsets, [0]);
  }
});

test("playlist item reads require ownership and a stable Spotify snapshot", async () => {
  const otherOwner = withProfile(async (url) => {
    assert.equal(url.pathname, "/v1/playlists/chosen");
    return globalThis.Response.json(playlist("chosen", "Chosen playlist", "another-user"));
  });
  await assert.rejects(readOwnedSpotifyPlaylistTracks(access, "chosen", otherOwner), { code: "playlist_unavailable" });

  let snapshotReads = 0;
  const changed = withPlaylistItems(
    () => globalThis.Response.json({ items: [], next: null }),
    () => `snapshot-${++snapshotReads}`,
  );
  await assert.rejects(readOwnedSpotifyPlaylistTracks(access, "chosen", changed), { code: "spotify_unavailable" });
});

function withOwnedPlaylist(remove) {
  const read = withProfile(() => globalThis.Response.json(playlist("owned", "Party")));
  return async (url, options) => options.method === "DELETE" ? remove(url, options) : read(url, options);
}

test("removal sends only the verified playlist URI and accepts an empty response or an already removed item", async () => {
  for (const status of [200, 204, 404]) {
    const requests = [];
    await removeOwnedSpotifyPlaylist(access, "owned", withOwnedPlaylist((url, options) => {
      requests.push({ url, options });
      return new globalThis.Response(null, { status });
    }));
    assert.equal(requests.length, 1);
    const [{ url, options }] = requests;
    assert.equal(url.href, "https://api.spotify.com/v1/me/library?uris=spotify%3Aplaylist%3Aowned");
    assert.equal(options.headers.authorization, "Bearer token");
    assert.equal(options.cache, "no-store");
    assert.equal(options.redirect, "error");
    assert.ok(options.signal instanceof globalThis.AbortSignal);
  }
});

test("removal stops before DELETE on missing, forbidden, mismatched or unowned playlists", async () => {
  for (const [result, code] of [
    [new globalThis.Response(null, { status: 404 }), null],
    [new globalThis.Response(null, { status: 403 }), "playlist_unavailable"],
    [globalThis.Response.json(playlist("other", "Party")), "playlist_unavailable"],
    [globalThis.Response.json(playlist("owned", "Party", "someone-else")), "playlist_unavailable"],
  ]) {
    const removal = removeOwnedSpotifyPlaylist(access, "owned", withProfile(() => result));
    if (code) await assert.rejects(removal, { code });
    else await removal;
  }
});

test("removal refuses stale account credentials and invalid playlist IDs", async () => {
  const calls = [];
  const send = async (url) => {
    calls.push(url.pathname);
    return globalThis.Response.json({ ...profile, account_id: "other" });
  };
  await assert.rejects(removeOwnedSpotifyPlaylist(access, "a,b", send), { code: "playlist_unavailable" });
  await assert.rejects(removeOwnedSpotifyPlaylist(access, "owned", send), { code: "spotify_reconnect_required" });
  assert.deepEqual(calls, ["/v1/me"]);
});

test("removal reports Spotify authorization, rate limit, service and transport errors", async () => {
  for (const [status, expected] of [
    [401, { code: "spotify_reconnect_required" }],
    [403, { code: "spotify_reconnect_required" }],
    [429, { code: "spotify_rate_limited", retryAfter: 12 }],
    [503, { code: "spotify_unavailable" }],
  ]) {
    const send = withOwnedPlaylist(() => new globalThis.Response(null, { status, headers: { "Retry-After": "12" } }));
    await assert.rejects(removeOwnedSpotifyPlaylist(access, "owned", send), expected);
  }
  for (const error of [new TypeError("network"), new globalThis.DOMException("timeout", "TimeoutError")]) {
    const send = withOwnedPlaylist(() => { throw error; });
    await assert.rejects(removeOwnedSpotifyPlaylist(access, "owned", send), { code: "spotify_unavailable" });
  }
});

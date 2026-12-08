import assert from "node:assert/strict";
import { Buffer } from "node:buffer";
import { createHash } from "node:crypto";
import process from "node:process";
import test from "node:test";
import { URL, URLSearchParams } from "node:url";
import { getFirestore, Timestamp } from "firebase-admin/firestore";
import { getFirebaseAdminApp } from "../../src/lib/firebase/admin.ts";
import { exchangeSpotifyCode } from "../../src/lib/spotify/client.ts";
import { SpotifyConnections } from "../../src/lib/spotify/connections.ts";
import { appOrigin, signIn } from "../events/emulator-session.mjs";

process.env.FIREBASE_AUTH_EMULATOR_HOST = "127.0.0.1:9099";
process.env.FIRESTORE_EMULATOR_HOST = "127.0.0.1:8080";
process.env.NEXT_PUBLIC_FIREBASE_PROJECT_ID = "demo-taal";

const db = getFirestore(getFirebaseAdminApp());
const connections = new SpotifyConnections(db);
const path = "/api/host/spotify";
const config = {
  clientId: "test-client",
  clientSecret: "test-secret",
  redirectUri: appOrigin + path + "/callback",
};
const playlistScopes = [
  "playlist-read-private",
  "playlist-read-collaborative",
  "playlist-modify-private",
  "playlist-modify-public",
];

async function fixture(t, approved = true) {
  const account = await signIn();
  const sessionKey = createHash("sha256").update(account.cookie.slice(account.cookie.indexOf("=") + 1)).digest("hex");
  const approval = db.collection("hostAccounts").doc(account.uid);
  const attempt = db.collection("spotifyAuthorizationAttempts").doc(account.uid);
  const connection = db.collection("spotifyConnections").doc(account.uid);
  const sessionRecord = db.collection("authSessions").doc(sessionKey);
  t.after(() => Promise.all([approval.delete(), attempt.delete(), connection.delete(), sessionRecord.delete()]));
  if (approved) await approval.create({});
  return { ...account, approval, attempt, connection, session: { uid: account.uid, sessionKey }, sessionRecord };
}

function start(account, origin = appOrigin) {
  return fetch(appOrigin + path, {
    method: "POST",
    headers: { origin, ...(account && { cookie: account.cookie }) },
  });
}

async function begin(account) {
  const response = await start(account);
  assert.equal(response.status, 200, await response.clone().text());
  assert.equal(response.headers.get("cache-control"), "no-store");
  const body = await response.json();
  assert.deepEqual(Object.keys(body), ["authorizationUrl"]);
  const url = new URL(body.authorizationUrl);
  assert.equal(url.origin + url.pathname, "https://accounts.spotify.com/authorize");
  assert.equal(url.searchParams.get("show_dialog"), "true");
  assert.equal(url.searchParams.get("response_type"), "code");
  assert.equal(url.searchParams.get("redirect_uri"), config.redirectUri);
  assert.equal(url.searchParams.get("client_id"), config.clientId);
  assert.deepEqual(url.searchParams.get("scope").split(" "), playlistScopes);
  assert.equal(url.searchParams.has("client_secret"), false);
  return url.searchParams.get("state");
}

async function assertCallback(account, query, status) {
  const response = await fetch(config.redirectUri + "?" + new URLSearchParams(query), {
    redirect: "manual",
    headers: account ? { cookie: account.cookie } : {},
  });
  assert.equal(response.status, 303);
  assert.equal(response.headers.get("cache-control"), "no-store");
  assert.equal(response.headers.get("referrer-policy"), "no-referrer");
  assert.equal(response.headers.get("location"), appOrigin + "/host/events?spotify=" + status);
}

async function dashboard(account, outcome) {
  const url = new URL("/host/events", appOrigin);
  if (outcome) url.searchParams.set("spotify", outcome);
  const response = await fetch(url, {
    redirect: "manual",
    headers: account ? { cookie: account.cookie } : {},
  });
  assert.equal(response.status, 200);
  return response.text();
}

function redeem(code, accountId, profileStatus = 200, scopes = playlistScopes) {
  return () => exchangeSpotifyCode(config, code, async (url, init) => {
    assert.equal(init.cache, "no-store");
    assert.equal(init.redirect, "error");
    if (String(url) === "https://accounts.spotify.com/api/token") {
      assert.equal(init.method, "POST");
      assert.equal(init.headers.authorization, "Basic " + Buffer.from("test-client:test-secret").toString("base64"));
      assert.deepEqual(Object.fromEntries(init.body), {
        grant_type: "authorization_code",
        code,
        redirect_uri: config.redirectUri,
      });
      return globalThis.Response.json({
        token_type: "Bearer",
        access_token: "access-" + code,
        refresh_token: "refresh-" + code,
        expires_in: 3_600,
        scope: scopes.join(" "),
      });
    }

    assert.equal(url, "https://api.spotify.com/v1/me");
    assert.equal(init.headers.authorization, "Bearer access-" + code);
    return globalThis.Response.json({ account_id: accountId }, { status: profileStatus });
  });
}

test("HTTP routes require the initiating approved session and consume denied attempts", async (t) => {
  const [host, other, guest] = await Promise.all([fixture(t), fixture(t), fixture(t, false)]);
  assert.equal((await start()).status, 401);
  assert.equal((await start(host, "https://example.test")).status, 403);
  const rejected = await start(guest);
  assert.equal(rejected.status, 403);
  assert.equal((await rejected.json()).code, "host_approval_required");
  assert.equal((await guest.attempt.get()).exists, false);

  const state = await begin(host);
  const callback = { state, error: "access_denied" };
  await assertCallback(null, callback, "sign_in_required");
  assert.match(await dashboard(null, "sign_in_required"), /Sign in again, then restart the Spotify connection/);
  await assertCallback(guest, callback, "host_approval_required");
  await assertCallback(other, callback, "invalid_attempt");

  const secondSession = await fetch(appOrigin + "/api/session", {
    method: "POST",
    headers: { origin: appOrigin, "content-type": "application/json" },
    body: JSON.stringify({ idToken: host.idToken }),
  });
  assert.equal(secondSession.status, 204);
  const otherCookie = secondSession.headers.get("set-cookie").split(";")[0];
  t.after(() => fetch(appOrigin + "/api/session", {
    method: "DELETE",
    headers: { origin: appOrigin, cookie: otherCookie },
  }));
  await assertCallback({ cookie: otherCookie }, callback, "invalid_attempt");
  await assertCallback(host, { ...callback, code: "must-not-be-exchanged" }, "invalid_attempt");
  await assertCallback(host, callback, "authorization_denied");
  await assertCallback(host, callback, "invalid_attempt");
  assert.equal((await host.connection.get()).exists, false);
  const recovery = await dashboard(host, "authorization_denied");
  assert.match(recovery, /Spotify access was declined/);
  assert.match(recovery, />Connect Spotify<\/button>/);
  assert.match(recovery, /Create a private event/);
});

test("expired attempts are rejected without contacting Spotify", async (t) => {
  const host = await fixture(t);
  const state = await begin(host);
  await host.attempt.update({ expiresAt: Timestamp.fromMillis(Date.now() - 1_000) });
  await assertCallback(host, { state, code: "must-not-be-exchanged" }, "invalid_attempt");
  assert.equal((await host.connection.get()).exists, false);
});

test("two hosts connect independently and an unsuccessful reconnect preserves the saved grant", async (t) => {
  const [first, second] = await Promise.all([fixture(t), fixture(t)]);
  const disconnected = await dashboard(first, "connected");
  assert.match(disconnected, /Spotify not connected/);
  assert.match(disconnected, />Connect Spotify<\/button>/);

  const [firstState, secondState] = await Promise.all([begin(first), begin(second)]);
  await connections.complete(first.session, firstState, redeem("first", "spotify-first"));
  assert.match(await dashboard(second), /Spotify not connected/);
  await connections.complete(second.session, secondState, redeem("second", "spotify-second"));
  const rendered = await dashboard(first);
  assert.match(rendered, />Spotify connected<\/p>/);
  assert.match(rendered, />Reconnect Spotify<\/button>/);
  assert.doesNotMatch(rendered, /access-first|refresh-first|spotify-first|spotify-second/);
  const firstGrant = (await first.connection.get()).data();
  const secondGrant = (await second.connection.get()).data();
  assert.equal(firstGrant.accountId, "spotify-first");
  assert.deepEqual(firstGrant.scopes, playlistScopes);
  assert.equal(secondGrant.accountId, "spotify-second");

  const clientRead = await fetch(
    "http://127.0.0.1:8080/v1/projects/demo-taal/databases/(default)/documents/spotifyConnections/" + first.uid,
    { headers: { authorization: "Bearer " + first.idToken } },
  );
  assert.equal(clientRead.status, 403);

  const failedState = await begin(first);
  await assert.rejects(connections.complete(first.session, failedState, redeem("denied", "spotify-first", 403)),
    { code: "account_unavailable" });
  assert.deepEqual((await first.connection.get()).data(), firstGrant);
  const recovery = await dashboard(first, "account_unavailable");
  assert.match(recovery, /Use your allowlisted Spotify account/);
  assert.match(recovery, />Reconnect Spotify<\/button>/);

  const partialState = await begin(first);
  await assert.rejects(
    connections.complete(first.session, partialState, redeem("partial", "spotify-first", 200, ["playlist-read-private"])),
    { code: "authorization_failed" },
  );
  assert.deepEqual((await first.connection.get()).data(), firstGrant);

  const reconnectState = await begin(first);
  await connections.complete(first.session, reconnectState, redeem("reconnect", "spotify-first"));
  assert.equal((await first.connection.get()).get("refreshToken"), "refresh-reconnect");
  assert.deepEqual((await second.connection.get()).data(), secondGrant);
  assert.match(await dashboard(second), />Spotify connected<\/p>/);
});

test("playlist access requires a scoped connection and refreshes expired tokens on the server", async (t) => {
  const host = await fixture(t);
  const noRequest = () => assert.fail("Spotify request was unexpected");
  await host.connection.set({ accountId: "spotify-host", accessToken: "legacy", connectedAt: Timestamp.now() });
  await assert.rejects(connections.getPlaylistAccess(host.session, config, noRequest),
    { code: "spotify_reconnect_required" });

  const state = await begin(host);
  await connections.complete(host.session, state, redeem("original", "spotify-host"));
  const original = await connections.getPlaylistAccess(host.session, config, noRequest);
  assert.deepEqual(original, {
    accountId: "spotify-host",
    connectionId: (await host.connection.get()).get("connectionId"),
    accessToken: "access-original",
  });

  await host.connection.update({ accessTokenExpiresAt: Timestamp.fromMillis(Date.now() - 1_000) });
  const invalidGrant = async () => globalThis.Response.json({ error: "invalid_grant" }, { status: 400 });
  await assert.rejects(connections.getPlaylistAccess(host.session, config, invalidGrant),
    { code: "spotify_reconnect_required" });
  assert.equal((await host.connection.get()).get("refreshToken"), "refresh-original");

  const refreshed = await connections.getPlaylistAccess(host.session, config, async (url, init) => {
    assert.equal(String(url), "https://accounts.spotify.com/api/token");
    assert.equal(init.method, "POST");
    assert.equal(init.cache, "no-store");
    assert.equal(init.redirect, "error");
    assert.deepEqual(Object.fromEntries(init.body), { grant_type: "refresh_token", refresh_token: "refresh-original" });
    return globalThis.Response.json({ access_token: "access-refreshed", expires_in: 3_600, token_type: "Bearer" });
  });
  assert.deepEqual(refreshed, { ...original, accessToken: "access-refreshed" });
  const updated = await host.connection.get();
  assert.equal(updated.get("refreshToken"), "refresh-original");
  assert.deepEqual(updated.get("scopes"), playlistScopes);
  assert.ok(updated.get("accessTokenExpiresAt").toMillis() > Date.now());
  assert.deepEqual(await connections.getPlaylistAccess(host.session, config, noRequest), refreshed);
});

test("an in-flight refresh cannot overwrite a reconnect", async (t) => {
  const host = await fixture(t);
  const state = await begin(host);
  await connections.complete(host.session, state, redeem("original", "spotify-host"));
  await host.connection.update({ accessTokenExpiresAt: Timestamp.fromMillis(Date.now() - 1_000) });
  const originalId = (await host.connection.get()).get("connectionId");

  await assert.rejects(connections.getPlaylistAccess(host.session, config, async () => {
    const nextState = await begin(host);
    await connections.complete(host.session, nextState, redeem("reconnected", "spotify-other"));
    return globalThis.Response.json({
      access_token: "access-stale",
      refresh_token: "refresh-stale",
      expires_in: 3_600,
      token_type: "Bearer",
    });
  }), { code: "spotify_unavailable" });

  const record = await host.connection.get();
  assert.notEqual(record.get("connectionId"), originalId);
  assert.equal(record.get("accountId"), "spotify-other");
  assert.equal(record.get("accessToken"), "access-reconnected");
  assert.equal(record.get("refreshToken"), "refresh-reconnected");
});

test("a refresh rejected by Spotify can use a token already saved by a concurrent refresh", async (t) => {
  const host = await fixture(t);
  const state = await begin(host);
  await connections.complete(host.session, state, redeem("original", "spotify-host"));
  await host.connection.update({ accessTokenExpiresAt: Timestamp.fromMillis(Date.now() - 1_000) });

  const access = await connections.getPlaylistAccess(host.session, config, async () => {
    await connections.getPlaylistAccess(host.session, config, async () => globalThis.Response.json({
      access_token: "access-rotated",
      refresh_token: "refresh-rotated",
      expires_in: 3_600,
      token_type: "Bearer",
    }));
    return globalThis.Response.json({ error: "invalid_grant" }, { status: 400 });
  });

  const record = await host.connection.get();
  assert.equal(access.connectionId, record.get("connectionId"));
  assert.equal(access.accessToken, "access-rotated");
  assert.equal(record.get("refreshToken"), "refresh-rotated");
});

test("callbacks cannot replay or overwrite a newer attempt after code exchange starts", async (t) => {
  const host = await fixture(t);
  const state = await begin(host);
  const started = Promise.withResolvers();
  const release = Promise.withResolvers();
  const priorCompletion = connections.complete(host.session, state, async () => {
    started.resolve();
    await release.promise;
    return redeem("prior", "spotify-host")();
  });
  const rejected = assert.rejects(priorCompletion, { code: "invalid_attempt" });
  await Promise.race([started.promise, priorCompletion]);

  try {
    await assert.rejects(connections.complete(host.session, state, () => assert.fail("redeemed twice")),
      { code: "invalid_attempt" });
    const current = await begin(host);
    await connections.complete(host.session, current, redeem("current", "spotify-host"));
  } finally {
    release.resolve();
  }

  await rejected;
  assert.equal((await host.connection.get()).get("refreshToken"), "refresh-current");
});

test("a host approval or session revoked during code exchange prevents the grant from being saved", async (t) => {
  for (const [record, expected] of [["approval", "host_approval_required"], ["sessionRecord", "sign_in_required"]]) {
    const host = await fixture(t);
    const state = await begin(host);
    await assert.rejects(connections.complete(host.session, state, async () => {
      await host[record].delete();
      return redeem("revoked", "spotify-host")();
    }), { code: expected });
    assert.equal((await host.connection.get()).exists, false);
  }
});

import assert from "node:assert/strict";
import { randomUUID } from "node:crypto";
import process from "node:process";
import test from "node:test";
import { URLSearchParams } from "node:url";
import { getFirestore, Timestamp } from "firebase-admin/firestore";
import { eventAccountKey } from "../../src/lib/events/event-participant.ts";
import { GuestTrackLink } from "../../src/lib/events/guest-track-link.ts";
import { GuestTrackSearch } from "../../src/lib/events/guest-track-search.ts";
import { getFirebaseAdminApp } from "../../src/lib/firebase/admin.ts";
import { SpotifyAppTokens } from "../../src/lib/spotify/app-token.ts";
import { appOrigin, signIn } from "../events/emulator-session.mjs";

process.env.FIREBASE_AUTH_EMULATOR_HOST = "127.0.0.1:9099";
process.env.FIRESTORE_EMULATOR_HOST = "127.0.0.1:8080";
process.env.NEXT_PUBLIC_FIREBASE_PROJECT_ID = "demo-taal";

const db = getFirestore(getFirebaseAdminApp());
const credentials = { clientId: "test-client", clientSecret: "test-secret" };
const trackId = "4uLU6hMCjMI75M1A2tKUQC";
const shareLink = `https://open.spotify.com/track/${trackId}?si=1a2b3c4d5e6f7a8b&context=spotify%3Aplaylist%3Ax`;

async function createEvent(t, ownerUid = `host-${randomUUID()}`) {
  const event = db.collection("events").doc(`test-${randomUUID()}`);
  t.after(() => db.recursiveDelete(event));
  await event.create({ ownerUid, name: "Track link event", startAt: null, listed: false });
  return { event, ownerUid };
}

async function addMember(event, uid, details = {}) {
  const ref = event.collection("participants").doc(eventAccountKey(uid));
  await ref.create({
    uid,
    membershipStatus: "active",
    blockedAt: null,
    rsvpStatus: "confirmed",
    waitlistPosition: null,
    joinedAt: Timestamp.now(),
    ...details,
  });
  return ref;
}

function attempts(event, uid) {
  return event.collection("trackSearchAttempts").doc(eventAccountKey(uid));
}

const catalogTrack = {
  type: "track",
  id: trackId,
  name: "Song",
  artists: [{ name: "First artist" }, { name: "Second artist" }],
  album: { name: "Album", images: [] },
  duration_ms: 200_000,
};

/** Fake Spotify that records every request so tests can prove refusals never reach it. */
function spotify(lookup = () => globalThis.Response.json(catalogTrack)) {
  const calls = [];
  const send = async (url) => {
    calls.push(url.href);
    if (url.origin === "https://accounts.spotify.com") {
      return globalThis.Response.json({ access_token: "app-token", token_type: "Bearer", expires_in: 3600 });
    }
    if (url.pathname.startsWith("/v1/search")) return globalThis.Response.json({ tracks: { items: [catalogTrack] } });
    return lookup(url);
  };
  const tokens = new SpotifyAppTokens(send);
  return {
    calls,
    links: new GuestTrackLink(credentials, db, tokens, send),
    searches: new GuestTrackSearch(credentials, db, tokens, send),
  };
}

test("a confirmed guest resolves a track ID with its title and artists, and the lookup is counted", async (t) => {
  const { event } = await createEvent(t);
  const uid = `guest-${randomUUID()}`;
  await addMember(event, uid);
  const { calls, links } = spotify();

  const result = await links.resolve(event.id, uid, trackId);
  assert.equal(result.status, "found");
  assert.equal(result.track.id, trackId);
  assert.equal(result.track.name, "Song");
  assert.deepEqual(result.track.artists, ["First artist", "Second artist"]);
  assert.equal(result.track.url, `https://open.spotify.com/track/${trackId}`);
  assert.deepEqual(calls.filter((href) => href.startsWith("https://api.spotify.com/")),
    [`https://api.spotify.com/v1/tracks/${trackId}?market=US`]);
  assert.equal((await attempts(event, uid).get()).get("count"), 1);
});

test("unavailable tracks produce no track, but still use the guest's budget", async (t) => {
  const { event } = await createEvent(t);
  const uid = `guest-${randomUUID()}`;
  await addMember(event, uid);
  for (const lookup of [
    () => globalThis.Response.json({ error: { status: 404 } }, { status: 404 }),
    () => globalThis.Response.json({ error: { status: 400 } }, { status: 400 }),
    () => globalThis.Response.json({ ...catalogTrack, is_playable: false }),
    // A copy whose linked_from names another track contradicts the lookup.
    () => globalThis.Response.json({ ...catalogTrack, id: "0000000000000000000000", linked_from: { id: "2222222222222222222222" } }),
  ]) {
    const { links } = spotify(lookup);
    assert.deepEqual(await links.resolve(event.id, uid, trackId), { status: "track_unavailable" });
  }
  assert.equal((await attempts(event, uid).get()).get("count"), 4);

  // A malformed ID never reaches Spotify, even after access is granted.
  const { calls, links } = spotify();
  for (const id of ["", "short", `${trackId}x`, "../../v1/me/playlists00", null]) {
    assert.deepEqual(await links.resolve(event.id, uid, id), { status: "track_unavailable" }, String(id));
  }
  assert.deepEqual(calls, []);
});

test("guests without a confirmed RSVP, removed or blocked guests, hosts, and outsiders never reach Spotify", async (t) => {
  const { event, ownerUid } = await createEvent(t);
  const cases = [
    [{ rsvpStatus: "waitlisted", waitlistPosition: 1 }, "confirmed_rsvp_required"],
    [{ rsvpStatus: "none" }, "confirmed_rsvp_required"],
    [{ membershipStatus: "canceled", rsvpStatus: "none" }, "event_unavailable"],
    [{ membershipStatus: "removed" }, "event_unavailable"],
    [{ blockedAt: Timestamp.now() }, "event_unavailable"],
  ];
  const { calls, links } = spotify();
  for (const [details, status] of cases) {
    const uid = `guest-${randomUUID()}`;
    await addMember(event, uid, details);
    assert.deepEqual(await links.resolve(event.id, uid, trackId), { status }, JSON.stringify(details));
    assert.equal((await attempts(event, uid).get()).exists, false, "refusals are not counted");
  }

  assert.deepEqual(await links.resolve(event.id, ownerUid, trackId), { status: "confirmed_rsvp_required" });
  await addMember(event, ownerUid);
  assert.deepEqual(await links.resolve(event.id, ownerUid, trackId), { status: "confirmed_rsvp_required" });

  const outsider = `guest-${randomUUID()}`;
  assert.deepEqual(await links.resolve(event.id, outsider, trackId), { status: "event_unavailable" });
  for (const eventId of [`test-${randomUUID()}`, "Bad_ID", "../events", ""]) {
    assert.deepEqual(await links.resolve(eventId, outsider, trackId), { status: "event_unavailable" }, eventId);
  }
  assert.deepEqual(calls, []);
});

test("missing Spotify credentials fail only after access is checked", async (t) => {
  const { event } = await createEvent(t);
  const [confirmed, waitlisted] = [`guest-${randomUUID()}`, `guest-${randomUUID()}`];
  await addMember(event, confirmed);
  await addMember(event, waitlisted, { rsvpStatus: "waitlisted", waitlistPosition: 1 });
  const never = async () => assert.fail("no Spotify request");
  const links = new GuestTrackLink(null, db, new SpotifyAppTokens(never), never);

  assert.deepEqual(await links.resolve(event.id, waitlisted, trackId), { status: "confirmed_rsvp_required" });
  await assert.rejects(links.resolve(event.id, confirmed, trackId), { code: "spotify_unavailable" });
});

test("searches and pasted links share one budget per guest and event", async (t) => {
  const { event } = await createEvent(t);
  const uid = `guest-${randomUUID()}`;
  await addMember(event, uid);
  const { calls, links, searches } = spotify();

  for (let index = 0; index < 29; index += 1) {
    assert.equal((await searches.search(event.id, uid, "song")).status, "found", `search ${index + 1}`);
  }
  assert.equal((await links.resolve(event.id, uid, trackId)).status, "found");
  const reached = calls.length;

  const limitedLink = await links.resolve(event.id, uid, trackId);
  assert.equal(limitedLink.status, "rate_limited");
  assert.ok(limitedLink.retryAfter >= 1 && limitedLink.retryAfter <= 60, String(limitedLink.retryAfter));
  assert.equal((await searches.search(event.id, uid, "song")).status, "rate_limited");
  assert.equal(calls.length, reached, "limited lookups do not reach Spotify");
  assert.equal((await attempts(event, uid).get()).get("count"), 30);

  // Thirty links first also exhaust searches.
  const other = `guest-${randomUUID()}`;
  await addMember(event, other);
  await attempts(event, other).set({ count: 29, resetsAt: Timestamp.fromMillis(Date.now() + 60_000) });
  assert.equal((await links.resolve(event.id, other, trackId)).status, "found");
  assert.equal((await searches.search(event.id, other, "song")).status, "rate_limited");
});

test("concurrent link lookups cannot exceed the budget", async (t) => {
  const { event } = await createEvent(t);
  const uid = `guest-${randomUUID()}`;
  await addMember(event, uid);
  await attempts(event, uid).set({ count: 28, resetsAt: Timestamp.fromMillis(Date.now() + 60_000) });
  const { links, searches } = spotify();

  const results = await Promise.all([
    ...Array.from({ length: 3 }, () => links.resolve(event.id, uid, trackId)),
    ...Array.from({ length: 3 }, () => searches.search(event.id, uid, "song")),
  ]);
  const statuses = results.map((result) => result.status);
  assert.equal(statuses.filter((status) => status === "found").length, 2, statuses.join());
  assert.equal(statuses.filter((status) => status === "rate_limited").length, 4, statuses.join());
  assert.equal((await attempts(event, uid).get()).get("count"), 30);
});

function request(eventId, account, query = `?${new URLSearchParams({ url: shareLink })}`) {
  return fetch(`${appOrigin}/api/events/${encodeURIComponent(eventId)}/track-link${query}`, {
    headers: account ? { cookie: account.cookie } : {},
  });
}

async function expectError(response, status, code) {
  const text = await response.text();
  assert.equal(response.status, status, text);
  assert.equal(response.headers.get("cache-control"), "no-store");
  const body = JSON.parse(text);
  assert.deepEqual(Object.keys(body).sort(), ["code", "message"]);
  assert.equal(body.code, code);
  for (const secret of ["test-secret", "test-client", "access_token", "Bearer"]) {
    assert.equal(text.includes(secret), false, `${secret} in ${text}`);
  }
  return body;
}

test("the track link route checks the session and the link before the event or Spotify", async (t) => {
  const [host, guest, waitlisted, outsider] = await Promise.all([signIn(), signIn(), signIn(), signIn()]);
  const { event } = await createEvent(t, host.uid);
  await addMember(event, guest.uid);
  await addMember(event, waitlisted.uid, { rsvpStatus: "waitlisted", waitlistPosition: 1 });

  await expectError(await request(event.id), 401, "sign_in_required");
  await expectError(await request(event.id, { cookie: "__session=forged" }), 401, "sign_in_required");

  const query = (url) => `?${new URLSearchParams({ url })}`;
  const refused = [
    ["", /track link/],
    [`?url=`, /track link/],
    [`?url=a&url=b`, /track link/],
    [`?link=${encodeURIComponent(shareLink)}`, /track link/],
    [`${query(shareLink)}&url=${encodeURIComponent(shareLink)}`, /track link/],
    [query(`https://evil.test/track/${trackId}`), /track link/],
    [query(`https://open.spotify.com.evil.test/track/${trackId}`), /track link/],
    [query(`http://127.0.0.1:9099/track/${trackId}`), /track link/],
    [query(`https://open.spotify.com:8443/track/${trackId}`), /track link/],
    [query(`javascript:alert(1)`), /track link/],
    [query(`https://open.spotify.com/track/${trackId}x`), /track link/],
    [query(`https://open.spotify.com/track/${trackId}?si=${"a".repeat(512)}`), /track link/],
    [query(`https://open.spotify.com/album/${trackId}`), /isn’t a song/],
    [query(`https://open.spotify.com/playlist/${trackId}`), /isn’t a song/],
    [query(`spotify:artist:${trackId}`), /isn’t a song/],
    [query("https://spotify.link/AbCdEf"), /open\.spotify\.com/],
    [query("Dancing Queen"), /track link/],
    [`?url=https%3A%2F%2Fopen.spotify.com%2Ftrack%2F${trackId}%00`, /track link/],
  ];
  for (const [search, message] of refused) {
    const body = await expectError(await request(event.id, guest, search), 400, "invalid_track_link");
    assert.match(body.message, message, search);
  }
  // A bad link is refused before the event is read, so it costs nothing and reveals nothing about the event.
  await expectError(await request(`test-${randomUUID()}`, outsider, query(`https://evil.test/${trackId}`)),
    400, "invalid_track_link");
  assert.equal((await attempts(event, guest.uid).get()).exists, false, "invalid links are not counted");

  await expectError(await request(event.id, waitlisted), 403, "confirmed_rsvp_required");
  await expectError(await request(event.id, host), 403, "confirmed_rsvp_required");
  await expectError(await request(event.id, outsider), 404, "event_unavailable");
  await expectError(await request(`test-${randomUUID()}`, guest), 404, "event_unavailable");
  await expectError(await request("Bad_ID", guest), 404, "event_unavailable");
  for (const account of [waitlisted, host, outsider]) {
    assert.equal((await attempts(event, account.uid).get()).exists, false);
  }
});

test("a confirmed guest's valid link reaches Spotify, then shares the rate limit with search", async (t) => {
  const guest = await signIn();
  const { event } = await createEvent(t);
  await addMember(event, guest.uid);

  // Next.js runs with placeholder Spotify credentials, so the lookup itself fails after access is granted.
  for (const link of [shareLink, `spotify:track:${trackId}`, `open.spotify.com/intl-de/track/${trackId}`]) {
    const response = await request(event.id, guest, `?${new URLSearchParams({ url: link })}`);
    await expectError(response, 503, "spotify_unavailable");
    assert.equal(response.headers.get("retry-after"), null);
  }
  assert.equal((await attempts(event, guest.uid).get()).get("count"), 3);

  await attempts(event, guest.uid).set({ count: 30, resetsAt: Timestamp.fromMillis(Date.now() + 42_000) });
  const limited = await request(event.id, guest);
  const body = await expectError(limited, 429, "rate_limited");
  const retryAfter = Number(limited.headers.get("retry-after"));
  assert.ok(retryAfter >= 40 && retryAfter <= 42, String(retryAfter));
  // The budget is shared, so the message must not blame searches or links alone.
  assert.match(body.message, /^Too many song lookups\. Try again in 4[0-2] seconds\.$/);

  const search = await fetch(`${appOrigin}/api/events/${encodeURIComponent(event.id)}/track-search?q=song`, {
    headers: { cookie: guest.cookie },
  });
  const searchBody = await expectError(search, 429, "rate_limited");
  assert.match(searchBody.message, /^Too many song lookups\. Try again in 4[0-2] seconds\.$/);
});

import assert from "node:assert/strict";
import { randomUUID } from "node:crypto";
import process from "node:process";
import test from "node:test";
import { getFirestore, Timestamp } from "firebase-admin/firestore";
import { eventAccountKey } from "../../src/lib/events/event-participant.ts";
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

async function createEvent(t, ownerUid = `host-${randomUUID()}`) {
  const event = db.collection("events").doc(`test-${randomUUID()}`);
  t.after(() => db.recursiveDelete(event));
  await event.create({ ownerUid, name: "Track search event", startAt: null, listed: false });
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

/** Fake Spotify that records every request so tests can prove refusals never reach it. */
function spotify(items = [{ type: "track", id: trackId, name: "Song", artists: [{ name: "Artist" }] }]) {
  const calls = [];
  const send = async (url) => {
    calls.push(url.href);
    return url.origin === "https://accounts.spotify.com"
      ? globalThis.Response.json({ access_token: "app-token", token_type: "Bearer", expires_in: 3600 })
      : globalThis.Response.json({ tracks: { items } });
  };
  const service = new GuestTrackSearch(credentials, db, new SpotifyAppTokens(send), send);
  return { calls, service };
}

test("a confirmed guest finds tracks and the search is counted", async (t) => {
  const { event } = await createEvent(t);
  const uid = `guest-${randomUUID()}`;
  await addMember(event, uid);
  const { calls, service } = spotify();

  const result = await service.search(event.id, uid, "song");
  assert.equal(result.status, "found");
  assert.deepEqual(result.tracks.map((track) => track.id), [trackId]);
  assert.equal(calls.length, 2);
  assert.equal((await attempts(event, uid).get()).get("count"), 1);

  const empty = spotify([]);
  assert.deepEqual(await empty.service.search(event.id, uid, "nothing"), { status: "found", tracks: [] });
});

test("guests without a confirmed RSVP, removed or blocked guests, and hosts never reach Spotify", async (t) => {
  const { event, ownerUid } = await createEvent(t);
  const cases = [
    [{ rsvpStatus: "waitlisted", waitlistPosition: 1 }, "confirmed_rsvp_required"],
    [{ rsvpStatus: "none" }, "confirmed_rsvp_required"],
    [{ membershipStatus: "canceled", rsvpStatus: "none" }, "event_unavailable"],
    [{ membershipStatus: "removed" }, "event_unavailable"],
    [{ blockedAt: Timestamp.now() }, "event_unavailable"],
    [{ blockedAt: Timestamp.now(), rsvpStatus: "waitlisted", waitlistPosition: 1 }, "event_unavailable"],
  ];
  const { calls, service } = spotify();
  for (const [details, status] of cases) {
    const uid = `guest-${randomUUID()}`;
    await addMember(event, uid, details);
    assert.deepEqual(await service.search(event.id, uid, "song"), { status }, JSON.stringify(details));
    assert.equal((await attempts(event, uid).get()).exists, false, "refusals are not counted");
  }

  // The host is refused even with a confirmed participant record of their own.
  assert.deepEqual(await service.search(event.id, ownerUid, "song"), { status: "confirmed_rsvp_required" });
  await addMember(event, ownerUid);
  assert.deepEqual(await service.search(event.id, ownerUid, "song"), { status: "confirmed_rsvp_required" });

  const outsider = `guest-${randomUUID()}`;
  assert.deepEqual(await service.search(event.id, outsider, "song"), { status: "event_unavailable" });
  assert.deepEqual(await service.search(`test-${randomUUID()}`, outsider, "song"), { status: "event_unavailable" });
  for (const eventId of ["Bad_ID", "../events", "", "a/b"]) {
    assert.deepEqual(await service.search(eventId, outsider, "song"), { status: "event_unavailable" }, eventId);
  }
  assert.deepEqual(calls, []);
});

test("membership changes take effect on the next search", async (t) => {
  const { event } = await createEvent(t);
  const uid = `guest-${randomUUID()}`;
  const member = await addMember(event, uid);
  const { calls, service } = spotify();
  assert.equal((await service.search(event.id, uid, "song")).status, "found");
  const reached = calls.length;

  await member.update({ rsvpStatus: "none" });
  assert.deepEqual(await service.search(event.id, uid, "song"), { status: "confirmed_rsvp_required" });
  await member.update({ rsvpStatus: "confirmed", blockedAt: Timestamp.now() });
  assert.deepEqual(await service.search(event.id, uid, "song"), { status: "event_unavailable" });
  assert.equal(calls.length, reached);
});

test("missing Spotify credentials fail only after access is checked", async (t) => {
  const { event } = await createEvent(t);
  const [confirmed, waitlisted] = [`guest-${randomUUID()}`, `guest-${randomUUID()}`];
  await addMember(event, confirmed);
  await addMember(event, waitlisted, { rsvpStatus: "waitlisted", waitlistPosition: 1 });
  const service = new GuestTrackSearch(null, db, new SpotifyAppTokens(async () => assert.fail("no token request")),
    async () => assert.fail("no search request"));

  assert.deepEqual(await service.search(event.id, waitlisted, "song"), { status: "confirmed_rsvp_required" });
  await assert.rejects(service.search(event.id, confirmed, "song"), { code: "spotify_unavailable" });
});

test("each guest gets 30 searches per minute for each event", async (t) => {
  const { event } = await createEvent(t);
  const [uid, other] = [`guest-${randomUUID()}`, `guest-${randomUUID()}`];
  await addMember(event, uid);
  await addMember(event, other);
  const { calls, service } = spotify();

  for (let index = 0; index < 30; index += 1) {
    assert.equal((await service.search(event.id, uid, "song")).status, "found", `search ${index + 1}`);
  }
  const searches = calls.length;
  const limited = await service.search(event.id, uid, "song");
  assert.equal(limited.status, "rate_limited");
  assert.ok(Number.isInteger(limited.retryAfter) && limited.retryAfter >= 1 && limited.retryAfter <= 60, limited.retryAfter);
  assert.equal(calls.length, searches, "a limited search does not reach Spotify");
  assert.equal((await attempts(event, uid).get()).get("count"), 30, "a limited search is not counted");

  // Another guest and the same guest at another event keep their own budget.
  assert.equal((await service.search(event.id, other, "song")).status, "found");
  const { event: second } = await createEvent(t);
  await addMember(second, uid);
  assert.equal((await service.search(second.id, uid, "song")).status, "found");

  // After the window ends, the count starts over.
  await attempts(event, uid).set({ count: 30, resetsAt: Timestamp.fromMillis(Date.now() - 1) });
  assert.equal((await service.search(event.id, uid, "song")).status, "found");
  const window = (await attempts(event, uid).get()).data();
  assert.equal(window.count, 1);
  assert.ok(window.resetsAt.toMillis() > Date.now() + 50_000);
});

test("concurrent searches cannot exceed the per-minute budget", async (t) => {
  const { event } = await createEvent(t);
  const uid = `guest-${randomUUID()}`;
  await addMember(event, uid);
  await attempts(event, uid).set({ count: 27, resetsAt: Timestamp.fromMillis(Date.now() + 60_000) });
  const { service } = spotify();

  const results = await Promise.all(Array.from({ length: 8 }, () => service.search(event.id, uid, "song")));
  const statuses = results.map((result) => result.status);
  assert.equal(statuses.filter((status) => status === "found").length, 3, statuses.join());
  assert.equal(statuses.filter((status) => status === "rate_limited").length, 5, statuses.join());
  assert.equal((await attempts(event, uid).get()).get("count"), 30);
});

function request(eventId, account, query) {
  return fetch(`${appOrigin}/api/events/${encodeURIComponent(eventId)}/track-search${query ?? "?q=song"}`, {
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
  return response;
}

test("the track search route checks the session, query, and RSVP before searching", async (t) => {
  const [host, guest, waitlisted, outsider] = await Promise.all([signIn(), signIn(), signIn(), signIn()]);
  const { event } = await createEvent(t, host.uid);
  await addMember(event, guest.uid);
  await addMember(event, waitlisted.uid, { rsvpStatus: "waitlisted", waitlistPosition: 1 });

  await expectError(await request(event.id), 401, "sign_in_required");
  await expectError(await request(event.id, { cookie: "__session=forged" }), 401, "sign_in_required");
  for (const query of ["", "?q=", "?q=%20%20", "?q=a&q=b", `?q=${"a".repeat(101)}`, "?q=bad%00byte", "?query=song"]) {
    await expectError(await request(event.id, guest, query), 400, "invalid_input");
  }
  await expectError(await request(event.id, waitlisted), 403, "confirmed_rsvp_required");
  await expectError(await request(event.id, host), 403, "confirmed_rsvp_required");
  await expectError(await request(event.id, outsider), 404, "event_unavailable");
  await expectError(await request(`test-${randomUUID()}`, guest), 404, "event_unavailable");
  await expectError(await request("Bad_ID", guest), 404, "event_unavailable");
  for (const account of [waitlisted, host, outsider]) {
    assert.equal((await attempts(event, account.uid).get()).exists, false);
  }
});

test("a confirmed guest gets a distinguishable Spotify failure, then a rate limit with Retry-After", async (t) => {
  const guest = await signIn();
  const { event } = await createEvent(t);
  await addMember(event, guest.uid);

  // Next.js runs with placeholder Spotify credentials, so the search itself fails instead of returning [].
  const failed = await expectError(await request(event.id, guest, `?q=${"a".repeat(100)}`), 503, "spotify_unavailable");
  assert.equal(failed.headers.get("retry-after"), null);
  assert.equal((await attempts(event, guest.uid).get()).get("count"), 1);

  await attempts(event, guest.uid).set({ count: 30, resetsAt: Timestamp.fromMillis(Date.now() + 42_000) });
  const limited = await expectError(await request(event.id, guest), 429, "rate_limited");
  const retryAfter = Number(limited.headers.get("retry-after"));
  assert.ok(retryAfter >= 40 && retryAfter <= 42, String(retryAfter));
});

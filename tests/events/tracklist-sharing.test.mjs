import assert from "node:assert/strict";
import { createHash, randomBytes, randomUUID } from "node:crypto";
import process from "node:process";
import test from "node:test";
import { URL } from "node:url";
import { gzipSync } from "node:zlib";
import { initializeApp } from "firebase-admin/app";
import { getFirestore, Timestamp } from "firebase-admin/firestore";
import { appOrigin, signIn } from "./emulator-session.mjs";

process.env.FIRESTORE_EMULATOR_HOST = "127.0.0.1:8080";
process.env.FIREBASE_AUTH_EMULATOR_HOST = "127.0.0.1:9099";
const db = getFirestore(initializeApp({ projectId: "demo-taal" }));

const playlistId = "37i9dQZF1DXcBWIGoYBM5M";
// The stored tracks carry an extra field to prove guests only receive the projected fields.
const storedTracks = [
  { id: "4uLU6hMCjMI75M1A2tKUQC", name: "First song", artists: ["Artist one"], requestedBy: "Private requester" },
  { id: "7GhIk7Il098yCjg4BQjzvb", name: "Second song", artists: ["Artist two", "Artist three"] },
];
const sharedTracks = storedTracks.map(({ id, name, artists }) => ({ id, name, artists }));

function api(path, account, options = {}) {
  return fetch(`${appOrigin}/api/${path}`, {
    ...options,
    headers: { origin: appOrigin, ...(account && { cookie: account.cookie }), ...options.headers },
  });
}

const readTracklist = (event, account) => api(`events/${event.id}/tracklist`, account);
const readSharing = (event, account) => api(`host/events/${event.id}/tracklist-sharing`, account);
function share(event, account, body, headers = {}) {
  return api(`host/events/${event.id}/tracklist-sharing`, account, {
    method: "PUT", headers: { "content-type": "application/json", ...headers }, body: JSON.stringify(body),
  });
}

async function expectJson(response, status) {
  assert.equal(response.status, status, await response.clone().text());
  assert.equal(response.headers.get("cache-control"), "private, no-store");
  return response.json();
}

async function expectCode(response, status, code) {
  assert.equal((await expectJson(response, status)).code, code);
}

async function expectShared(event, account) {
  assert.deepEqual(await expectJson(await readTracklist(event, account), 200), {
    playlist: { name: "Party playlist", url: `https://open.spotify.com/playlist/${playlistId}` },
    tracklist: sharedTracks,
  });
}

async function createEvent(t, host, { capacity = null, synced = true } = {}) {
  const event = db.collection("events").doc(`test-${randomUUID()}`);
  t.after(() => db.recursiveDelete(event));
  await event.create({
    ownerUid: host.uid, name: "Tracklist event", startAt: Timestamp.fromMillis(Date.now() + 86_400_000), capacity,
    spotifyPlaylist: { id: playlistId, name: "Party playlist", accountId: "spotify-host" },
    ...(synced && { spotifyTracklist: { revision: randomUUID(), partCount: 1 } }),
  });
  if (synced) await event.collection("tracklistParts").doc("0").create({ data: gzipSync(JSON.stringify(storedTracks)) });
  return event;
}

function participant(event, account) {
  return event.collection("participants").doc(createHash("sha256").update(account.uid).digest("hex"));
}

async function addGuest(event, account, rsvpStatus = "confirmed", waitlistPosition = null) {
  const ref = participant(event, account);
  await ref.create({
    uid: account.uid, membershipStatus: "active", rsvpStatus, waitlistPosition, blockedAt: null, joinedAt: Timestamp.now(),
  });
  return ref;
}

test("only the event owner can read or change tracklist sharing", async (t) => {
  const [host, guest, waiting, outsider] = await Promise.all(Array.from({ length: 4 }, () => signIn()));
  const event = await createEvent(t, host);
  const [guestRef, waitingRef] = await Promise.all([addGuest(event, guest), addGuest(event, waiting, "waitlisted", 1)]);

  await expectCode(await readSharing(event, null), 401, "sign_in_required");
  await expectCode(await share(event, null, { mode: "confirmed" }), 401, "sign_in_required");
  for (const account of [guest, waiting, outsider]) {
    await expectCode(await readSharing(event, account), 404, "event_unavailable");
    await expectCode(await share(event, account, { mode: "confirmed" }), 404, "event_unavailable");
  }
  await expectCode(await share(event, host, { mode: "confirmed" }, { origin: "https://example.test" }), 403, "invalid_origin");
  await expectCode(await share(event, host, { mode: "confirmed" }, { "content-type": "text/plain" }), 415, "invalid_content_type");
  for (const body of [
    {}, { mode: "everyone" }, { mode: "selected" }, { mode: "selected", participantIds: [] },
    { mode: "confirmed", participantIds: [guestRef.id] }, { mode: "selected", participantIds: [guestRef.id, guestRef.id] },
    { mode: "selected", participantIds: ["bad/id"] }, { mode: "private", extra: true },
  ]) {
    await expectCode(await share(event, host, body), 400, "invalid_input");
  }
  assert.equal((await event.collection("tracklistSharing").doc("current").get()).exists, false, "refusals save nothing");

  const view = await expectJson(await readSharing(event, host), 200);
  assert.deepEqual(view, {
    name: "Tracklist event", mode: "private",
    confirmedGuests: [{ participantId: guestRef.id, label: guest.email, selected: false }],
  });

  // A selection must name currently confirmed guests.
  await expectCode(await share(event, host, { mode: "selected", participantIds: [waitingRef.id] }), 409, "stale_selection");
  await expectCode(await share(event, host, { mode: "selected", participantIds: [guestRef.id, "a".repeat(64)] }), 409, "stale_selection");
  assert.equal((await event.collection("tracklistSharing").doc("current").get()).exists, false);

  assert.deepEqual(await expectJson(await share(event, host, { mode: "selected", participantIds: [guestRef.id] }), 200),
    { mode: "selected", selectedCount: 1 });
  assert.equal((await expectJson(await readSharing(event, host), 200)).confirmedGuests[0].selected, true);
  const audit = await event.collection("auditEntries").where("action", "==", "event_tracklist_sharing_updated").get();
  assert.equal(audit.size, 1);
});

test("the tracklist is private until shared, and selected sharing excludes other guests", async (t) => {
  const [host, chosen, other, waiting, outsider] = await Promise.all(Array.from({ length: 5 }, () => signIn()));
  const event = await createEvent(t, host);
  const [chosenRef] = await Promise.all([
    addGuest(event, chosen), addGuest(event, other), addGuest(event, waiting, "waitlisted", 1),
  ]);

  await expectCode(await readTracklist(event, null), 401, "sign_in_required");
  await expectCode(await readTracklist(event, chosen), 403, "tracklist_not_shared");
  await expectCode(await readTracklist(event, waiting), 403, "confirmed_rsvp_required");
  await expectCode(await readTracklist(event, outsider), 404, "event_unavailable");
  await expectCode(await readTracklist({ id: `test-${randomUUID()}` }, chosen), 404, "event_unavailable");
  await expectShared(event, host);

  await expectJson(await share(event, host, { mode: "selected", participantIds: [chosenRef.id] }), 200);
  await expectShared(event, chosen);
  await expectCode(await readTracklist(event, other), 403, "tracklist_not_shared");
  await expectCode(await readTracklist(event, waiting), 403, "confirmed_rsvp_required");

  // The event view and page carry no tracklist for guests it is not shared with.
  const viewResponse = await api(`events/${event.id}`, other);
  assert.equal(viewResponse.status, 200);
  const view = await viewResponse.json();
  assert.doesNotMatch(JSON.stringify(view), /First song|open\.spotify\.com|Party playlist/);
  const page = (account) => fetch(`${appOrigin}/events/${event.id}`, { headers: { cookie: account.cookie } }).then((response) => response.text());
  assert.doesNotMatch(await page(other), /First song|open\.spotify\.com\/playlist/);
  const chosenPage = await page(chosen);
  assert.match(chosenPage, /First song/);
  assert.match(chosenPage, new RegExp(`open\\.spotify\\.com/playlist/${playlistId}`));
  assert.doesNotMatch(chosenPage, /Private requester/);

  // Losing confirmation blocks direct reads at once, and rejoining does not restore the selection.
  await chosenRef.update({ membershipStatus: "canceled", rsvpStatus: "none" });
  await expectCode(await readTracklist(event, chosen), 404, "event_unavailable");
  await chosenRef.update({ membershipStatus: "active", rsvpStatus: "confirmed", joinedAt: Timestamp.now() });
  await expectCode(await readTracklist(event, chosen), 403, "tracklist_not_shared");
});

test("all-confirmed sharing includes promoted guests until the owner withdraws it", async (t) => {
  const [host, first, promoted] = await Promise.all(Array.from({ length: 3 }, () => signIn()));
  const event = await createEvent(t, host, { capacity: 1 });
  const [firstRef] = await Promise.all([addGuest(event, first), addGuest(event, promoted, "waitlisted", 1)]);

  await expectJson(await share(event, host, { mode: "confirmed" }), 200);
  await expectShared(event, first);
  await expectCode(await readTracklist(event, promoted), 403, "confirmed_rsvp_required");

  // Raising capacity promotes the waitlisted guest, who can then read the shared tracklist.
  const capacity = await api(`host/events/${event.id}/capacity`, host, {
    method: "PATCH", headers: { "content-type": "application/json" }, body: JSON.stringify({ capacity: 2 }),
  });
  assert.equal(capacity.status, 200, await capacity.clone().text());
  await expectShared(event, promoted);

  // A removed guest loses access with their confirmation.
  await firstRef.update({ membershipStatus: "removed", blockedAt: Timestamp.now(), rsvpStatus: "none" });
  await expectCode(await readTracklist(event, first), 404, "event_unavailable");

  await expectJson(await share(event, host, { mode: "private" }), 200);
  await expectCode(await readTracklist(event, promoted), 403, "tracklist_not_shared");
  await expectShared(event, host);
});

test("a shared event without a synced tracklist returns the link and a null tracklist", async (t) => {
  const [host, guest] = await Promise.all([signIn(), signIn()]);
  const event = await createEvent(t, host, { synced: false });
  await addGuest(event, guest);
  await expectJson(await share(event, host, { mode: "confirmed" }), 200);
  assert.deepEqual(await expectJson(await readTracklist(event, guest), 200), {
    playlist: { name: "Party playlist", url: `https://open.spotify.com/playlist/${playlistId}` },
    tracklist: null,
  });
  const page = await (await fetch(`${appOrigin}/events/${event.id}`, { headers: { cookie: guest.cookie } })).text();
  assert.match(page, /The tracklist hasn’t synced yet\./);
  assert.doesNotMatch(page, /No playlist is linked yet/);
});

const sharingDoc = (event) => event.collection("tracklistSharing").doc("current");

test("a selected guest who is waitlisted again regains access when confirmed in the same membership", async (t) => {
  const [host, chosen] = await Promise.all([signIn(), signIn()]);
  const event = await createEvent(t, host);
  const chosenRef = await addGuest(event, chosen);
  await expectJson(await share(event, host, { mode: "selected", participantIds: [chosenRef.id] }), 200);
  await expectShared(event, chosen);

  // No app flow demotes a confirmed guest, so the record is changed directly. The selection is kept
  // per membership, so the same membership regains access once confirmed again.
  await chosenRef.update({ rsvpStatus: "waitlisted", waitlistPosition: 4 });
  await expectCode(await readTracklist(event, chosen), 403, "confirmed_rsvp_required");
  const waitingView = await expectJson(await readSharing(event, host), 200);
  assert.deepEqual(waitingView.confirmedGuests, [], "waitlisted guests are not offered for selection");
  await chosenRef.update({ rsvpStatus: "confirmed", waitlistPosition: null });
  await expectShared(event, chosen);
  assert.equal((await expectJson(await readSharing(event, host), 200)).confirmedGuests[0].selected, true);
});

test("switching modes replaces the selection, so returning to selected starts empty", async (t) => {
  const [host, chosen, other] = await Promise.all([signIn(), signIn(), signIn()]);
  const event = await createEvent(t, host);
  const [chosenRef] = await Promise.all([addGuest(event, chosen), addGuest(event, other)]);
  const selected = async () => Object.fromEntries((await expectJson(await readSharing(event, host), 200)).confirmedGuests
    .map(({ participantId, selected }) => [participantId, selected]));

  await expectJson(await share(event, host, { mode: "selected", participantIds: [chosenRef.id] }), 200);
  await expectShared(event, chosen);
  await expectCode(await readTracklist(event, other), 403, "tracklist_not_shared");

  await expectJson(await share(event, host, { mode: "confirmed" }), 200);
  await expectShared(event, chosen);
  await expectShared(event, other);
  assert.deepEqual(Object.values(await selected()), [false, false]);
  assert.equal((await expectJson(await readSharing(event, host), 200)).mode, "confirmed");

  await expectJson(await share(event, host, { mode: "private" }), 200);
  await expectCode(await readTracklist(event, chosen), 403, "tracklist_not_shared");
  await expectCode(await readTracklist(event, other), 403, "tracklist_not_shared");
  assert.deepEqual((await sharingDoc(event).get()).get("selected"), {});

  // The earlier selection is not remembered; selecting again shares with the new choice only.
  await expectJson(await share(event, host, { mode: "selected", participantIds: [chosenRef.id] }), 200);
  await expectShared(event, chosen);
  await expectCode(await readTracklist(event, other), 403, "tracklist_not_shared");
  const audits = await event.collection("auditEntries").where("action", "==", "event_tracklist_sharing_updated").get();
  assert.equal(audits.size, 4);
});

test("a selection racing the guest's cancellation never shares with a canceled membership", async (t) => {
  const host = await signIn();
  const statuses = new Set();
  for (let index = 0; index < 4; index++) {
    const guest = await signIn();
    const event = await createEvent(t, host);
    const guestRef = await addGuest(event, guest);
    const [put, canceled] = await Promise.all([
      share(event, host, { mode: "selected", participantIds: [guestRef.id] }),
      api(`events/${event.id}/rsvp`, guest, { method: "DELETE" }),
    ]);
    assert.equal(canceled.status, 204, await canceled.clone().text());
    statuses.add(put.status);
    assert.ok([200, 409].includes(put.status), String(put.status));
    if (put.status === 200) {
      assert.ok((await sharingDoc(event).get()).get(`selected.${guestRef.id}`) instanceof Timestamp);
    } else {
      await expectCode(put, 409, "stale_selection");
      assert.equal((await sharingDoc(event).get()).exists, false);
    }
    await expectCode(await readTracklist(event, guest), 404, "event_unavailable");
    // Rejoining starts a new membership, which the old selection does not cover.
    await guestRef.update({ membershipStatus: "active", rsvpStatus: "confirmed", joinedAt: Timestamp.now() });
    await expectCode(await readTracklist(event, guest), 403, "tracklist_not_shared");
  }
  // Which side wins varies between runs; both outcomes are checked above.
  assert.ok(statuses.size >= 1);
});

test("guests, waitlisted guests, and other hosts cannot open the sharing page", async (t) => {
  const [host, otherHost, guest, waiting] = await Promise.all(Array.from({ length: 4 }, () => signIn()));
  const event = await createEvent(t, host);
  await Promise.all([addGuest(event, guest), addGuest(event, waiting, "waitlisted", 1)]);
  await createEvent(t, otherHost);
  const page = (account) => fetch(`${appOrigin}/host/events/${event.id}/tracklist-sharing`, {
    headers: account ? { cookie: account.cookie } : {}, redirect: "manual",
  });

  for (const account of [otherHost, guest, waiting]) {
    const response = await page(account);
    assert.equal(response.status, 404);
    const html = await response.text();
    assert.equal(html.includes(guest.email), false);
    // The page title shows even on a 404, so check for the sharing form instead.
    assert.equal(html.includes("Who can see the tracklist"), false);
  }
  const signedOut = await page(null);
  assert.equal(signedOut.status, 307);
  assert.equal(new URL(signedOut.headers.get("location"), appOrigin).pathname, "/");
  const owner = await page(host);
  assert.equal(owner.status, 200);
  assert.match(await owner.text(), /Who can see the tracklist/);
});

test("malformed or oversized selections are refused without saving", async (t) => {
  const [host, guest] = await Promise.all([signIn(), signIn()]);
  const event = await createEvent(t, host);
  const guestRef = await addGuest(event, guest);
  const ids = (count) => Array.from({ length: count }, (_, index) => createHash("sha256").update(String(index)).digest("hex"));

  for (const body of [
    null, [], "selected", { mode: "SELECTED", participantIds: [guestRef.id] },
    { mode: "selected", participantIds: guestRef.id }, { mode: "selected", participantIds: [guestRef.id.toUpperCase()] },
    { mode: "selected", participantIds: [guestRef.id.slice(1)] }, { mode: "selected", participantIds: [7] },
    { mode: "selected", participantIds: [guestRef.id, null] }, { mode: "selected", participantIds: ids(501) },
    { mode: "private", participantIds: [guestRef.id] },
  ]) {
    await expectCode(await share(event, host, body), 400, "invalid_input");
  }
  const malformed = await api(`host/events/${event.id}/tracklist-sharing`, host, {
    method: "PUT", headers: { "content-type": "application/json" }, body: "{",
  });
  await expectCode(malformed, 400, "invalid_input");
  // Five hundred well-formed IDs pass validation and are then refused as unknown guests.
  await expectCode(await share(event, host, { mode: "selected", participantIds: ids(500) }), 409, "stale_selection");
  assert.equal((await sharingDoc(event).get()).exists, false);
});

test("the owner or a guest of another event cannot be selected", async (t) => {
  const [host, guest, elsewhere] = await Promise.all([signIn(), signIn(), signIn()]);
  const event = await createEvent(t, host);
  const otherEvent = await createEvent(t, host);
  const guestRef = await addGuest(event, guest);
  const elsewhereRef = await addGuest(otherEvent, elsewhere);
  const ownerId = participant(event, host).id;

  await expectCode(await share(event, host, { mode: "selected", participantIds: [ownerId] }), 409, "stale_selection");
  await expectCode(await share(event, host, { mode: "selected", participantIds: [elsewhereRef.id] }), 409, "stale_selection");
  await expectCode(await share(event, host, { mode: "selected", participantIds: [guestRef.id, elsewhereRef.id] }), 409,
    "stale_selection");
  assert.equal((await sharingDoc(event).get()).exists, false);
  await expectCode(await readTracklist(event, elsewhere), 404, "event_unavailable");
});

test("shared tracks stay out of listings, invite previews, and the event view", async (t) => {
  const [host, guest, outsider] = await Promise.all([signIn(), signIn(), signIn()]);
  const event = await createEvent(t, host);
  await event.update({ listed: true, name: "Listed tracklist event" });
  await addGuest(event, guest);
  await expectJson(await share(event, host, { mode: "confirmed" }), 200);
  const token = randomBytes(32).toString("base64url");
  const invite = db.collection("eventInvites").doc(token);
  t.after(() => invite.delete());
  await invite.create({
    eventId: event.id, slug: "tracklist-party", createdAt: Timestamp.now(),
    expiresAt: Timestamp.fromMillis(Date.now() + 60_000), expirationMode: "manual", disabledAt: null,
  });
  const leaks = /First song|Second song|Party playlist|open\.spotify\.com|Private requester/;
  const html = async (path, account) => {
    const response = await fetch(`${appOrigin}${path}`, { headers: account ? { cookie: account.cookie } : {} });
    assert.equal(response.status, 200, path);
    return response.text();
  };

  for (const account of [outsider, guest]) {
    const listings = await html("/", account);
    assert.match(listings, /Listed tracklist event/);
    assert.doesNotMatch(listings, leaks);
  }
  for (const account of [null, outsider]) {
    assert.doesNotMatch(await html(`/invite/tracklist-party-${token}`, account), leaks);
  }
  const view = await api(`events/${event.id}`, guest);
  assert.equal(view.status, 200);
  assert.doesNotMatch(await view.text(), leaks);

  // The shared response itself carries only the documented fields.
  const shared = await expectJson(await readTracklist(event, guest), 200);
  assert.deepEqual(Object.keys(shared).sort(), ["playlist", "tracklist"]);
  assert.deepEqual(Object.keys(shared.playlist).sort(), ["name", "url"]);
  for (const track of shared.tracklist) assert.deepEqual(Object.keys(track).sort(), ["artists", "id", "name"]);
});

test("the playlist link always points at open.spotify.com, and an event without a playlist returns nulls", async (t) => {
  const [host, guest] = await Promise.all([signIn(), signIn()]);
  const event = await createEvent(t, host);
  await addGuest(event, guest);
  await expectJson(await share(event, host, { mode: "confirmed" }), 200);

  for (const id of ["../../evil.test/x", "x?next=https://evil.test", "//evil.test", "a#b", "%2e%2e/admin"]) {
    await event.update({ "spotifyPlaylist.id": id });
    const { playlist } = await expectJson(await readTracklist(event, guest), 200);
    const url = new URL(playlist.url);
    assert.equal(url.origin, "https://open.spotify.com", id);
    assert.match(url.pathname, /^\/playlist\/[^/]+$/, id);
    assert.equal(url.search, "", id);
    assert.equal(url.hash, "", id);
  }

  const bare = await createEvent(t, host, { synced: false });
  await bare.update({ spotifyPlaylist: null });
  await addGuest(bare, guest);
  await expectJson(await share(bare, host, { mode: "confirmed" }), 200);
  assert.deepEqual(await expectJson(await readTracklist(bare, guest), 200), { playlist: null, tracklist: null });
  assert.deepEqual(await expectJson(await readTracklist(bare, host), 200), { playlist: null, tracklist: null });
  const page = await (await fetch(`${appOrigin}/events/${bare.id}`, { headers: { cookie: guest.cookie } })).text();
  assert.doesNotMatch(page, /open\.spotify\.com\/playlist/);
  assert.match(page, /No playlist is linked yet\./);
  assert.doesNotMatch(page, /hasn’t synced yet/);
});

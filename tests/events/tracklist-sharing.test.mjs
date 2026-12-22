import assert from "node:assert/strict";
import { createHash, randomUUID } from "node:crypto";
import process from "node:process";
import test from "node:test";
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
});

// Pre-pilot verification for #105: attendance and permission scenarios from mvp-architecture.md
// "First acceptance checks". Each test is one scenario on its own event.
//
// State changes go through the real APIs as signed-in hosts and guests. Firestore is written directly
// only where no API can act without a live service, and each place says so: approving the host account,
// the linked playlist with its synced tracklist, and song requests (both need Spotify). Firestore is
// read directly for stored history and queue positions that no API returns.
import assert from "node:assert/strict";
import { Blob } from "node:buffer";
import { createHash, randomInt, randomUUID } from "node:crypto";
import process from "node:process";
import { after, before, describe, test } from "node:test";
import { setTimeout } from "node:timers/promises";
import { gzipSync } from "node:zlib";
import { initializeApp } from "firebase-admin/app";
import { getFirestore, Timestamp } from "firebase-admin/firestore";
import { getStorage } from "firebase-admin/storage";
import sharp from "sharp";
import { appOrigin, signIn, signInByPhone } from "./emulator-session.mjs";

process.env.FIRESTORE_EMULATOR_HOST = "127.0.0.1:8080";
process.env.FIREBASE_STORAGE_EMULATOR_HOST = "127.0.0.1:9199";
process.env.STORAGE_EMULATOR_HOST = "http://127.0.0.1:9199";
const app = initializeApp({ projectId: "demo-taal", storageBucket: "demo-taal.appspot.com" });
const db = getFirestore(app);
const bucket = getStorage(app).bucket();

const day = 24 * 60 * 60 * 1_000;
const allGrants = ["postAnnouncements", "editDetails"];
const venue = "Private attendance venue";
const boardPost = "Private attendance announcement";
const playlistId = "37i9dQZF1DXcBWIGoYBM5M";
const playlistTrack = "4uLU6hMCjMI75M1A2tKUQC";
const pendingTrack = "7ouMYWpwJ422jRcDASZB7P";
const soloTrack = "3n3Ppam7vgaVa1iaRUc9Lp";

let host;
const eventIds = [];
const phoneUids = [];

before(async () => {
  host = await signIn();
  // Direct write: host approval is provisioned by trusted administration and has no API.
  await db.collection("hostAccounts").doc(host.uid).create({ profileId: randomUUID(), displayName: "Attendance Host" });
});

after(async () => {
  const owned = await Promise.all(eventIds.flatMap((id) => ["eventInvites", "eventEmailBatches"].map((collection) =>
    db.collection(collection).where("eventId", "==", id).get())));
  await Promise.all([
    db.collection("hostAccounts").doc(host.uid).delete(),
    ...phoneUids.map((uid) => db.collection("guestContacts").doc(uid).delete()),
    ...owned.flatMap(({ docs }) => docs.map(({ ref }) => ref.delete())),
    ...eventIds.flatMap((id) => [
      db.recursiveDelete(db.collection("events").doc(id)), bucket.deleteFiles({ prefix: `events/${id}/` }),
    ]),
  ]);
});

function get(path, account) {
  return fetch(appOrigin + path, { redirect: "manual", headers: { cookie: account.cookie } });
}

function send(method, path, account, body) {
  const json = body !== undefined && !(body instanceof globalThis.FormData);
  return fetch(appOrigin + path, {
    method,
    headers: { origin: appOrigin, cookie: account.cookie, ...(json && { "content-type": "application/json" }) },
    body: json ? JSON.stringify(body) : body,
  });
}

async function json(response, status) {
  const text = await response.text();
  assert.equal(response.status, status, text);
  return text ? JSON.parse(text) : null;
}

async function refused(response, status, code) {
  assert.equal((await json(response, status)).code, code);
}

const accounts = (count) => Promise.all(Array.from({ length: count }, () => signIn()));
const participantId = ({ uid }) => createHash("sha256").update(uid).digest("hex");
const eventRef = (id) => db.collection("events").doc(id);
const record = async (id, account) => (await eventRef(id).collection("participants").doc(participantId(account)).get()).data();
const stored = async (id, collection) =>
  (await eventRef(id).collection(collection).get()).docs.map((doc) => ({ id: doc.id, ...doc.data() }));

async function createEvent(capacity = null) {
  const { eventId } = await json(await send("POST", "/api/host/events", host,
    { requestId: randomUUID(), name: "Attendance scenario event", startAt: null, capacity }), 201);
  eventIds.push(eventId);
  return eventId;
}

async function createLink(id, slug = "party") {
  const link = await json(await send("POST", `/api/host/events/${id}/invites`, host,
    { slug, expiresAt: new Date(Math.floor((Date.now() + day) / 1_000) * 1_000).toISOString() }), 201);
  return `${link.slug}-${link.token}`;
}

const redeem = (invite, account) => send("POST", "/api/invites/redeem", account, { invite });
const rsvp = (id, account) => send("POST", `/api/events/${id}/rsvp`, account);
const cancel = (id, account) => send("DELETE", `/api/events/${id}/rsvp`, account);
const remove = (id, account) => send("DELETE", `/api/host/events/${id}/guests/${participantId(account)}`, host);
const addGuest = (id, signInId) => send("POST", `/api/host/events/${id}/guests`, host, { signIn: signInId });
const setCapacity = (id, capacity, removals = []) => send("PATCH", `/api/host/events/${id}/capacity`, host,
  { capacity, removeParticipantIds: removals.map(participantId) });
const permissionsPath = (id, account) => `/api/host/events/${id}/guests/${participantId(account)}/permissions`;
const setGrants = (id, account, grants) => send("PUT", permissionsPath(id, account), host, { grants });
const publish = (id, account, text) => send("POST", `/api/events/${id}/announcements`, account, { text });
const editDetails = (id, account, patch) => send("PATCH", `/api/host/events/${id}/details`, account, patch);

/** Redeems the link and submits an RSVP, returning the resulting status. */
async function join(id, invite, account) {
  assert.deepEqual(await json(await redeem(invite, account), 200), { eventId: id });
  return (await json(await rsvp(id, account), 200)).rsvpStatus;
}

/** Joins accounts one at a time, so their waiting order is known. */
async function joinInOrder(id, invite, guests) {
  const statuses = [];
  for (const guest of guests) statuses.push(await join(id, invite, guest));
  return statuses;
}

async function rsvpStatuses(id, guests) {
  return Promise.all(guests.map(async (guest) => (await json(await get(`/api/events/${id}`, guest), 200)).rsvpStatus));
}

async function assertStandardAccess(id, account) {
  const view = await json(await get(`/api/events/${id}`, account), 200);
  assert.deepEqual([view.role, view.rsvpStatus, view.canEditDetails], ["guest", "confirmed", undefined]);
  assert.equal((await json(await get(`/api/events/${id}/announcements`, account), 200)).canPublish, false);
  assert.deepEqual(await json(await get(permissionsPath(id, account), host), 200),
    { participantId: participantId(account), grants: [] });
  await refused(await publish(id, account, "Old grant"), 403, "posting_not_allowed");
  await refused(await editDetails(id, account, { name: "Old grant" }), 404, "event_unavailable");
}

async function imageForm(kind) {
  const image = await sharp({ create: { width: 20, height: 10, channels: 3, background: "#369" } }).png().toBuffer();
  const body = new globalThis.FormData();
  body.set("kind", kind);
  body.set("image", new Blob([image], { type: "image/png" }), "attendance.png");
  return body;
}

/** Direct write: linking and syncing a playlist needs a live Spotify account. Stored as a sync stores it. */
async function seedSyncedPlaylist(id) {
  const tracks = [{ id: playlistTrack, name: "Private playlist song", artists: ["Sample artist"] }];
  await eventRef(id).collection("tracklistParts").doc("0").create({ data: gzipSync(JSON.stringify(tracks)) });
  await eventRef(id).update({
    spotifyPlaylist: { id: playlistId, name: "Scenario playlist", accountId: "scenario-account" },
    spotifyTracklist: { revision: randomUUID(), partCount: 1 },
  });
}

/** Direct write: the request API looks the track up on Spotify first. Stored as an accepted request is. */
async function seedRequest(id, account, trackId) {
  await eventRef(id).collection("songRequests").doc(`${participantId(account)}_${trackId}`).create({
    uid: account.uid, participantId: participantId(account), trackId, name: "Sam", createdAt: Timestamp.now(),
    track: {
      id: trackId, name: `Song ${trackId.slice(0, 4)}`, artists: ["Sample artist"], album: null, imageUrl: null,
      durationMs: null, url: `https://open.spotify.com/track/${trackId}`,
    },
  });
}

// Scenarios share only the host account, so two can run at a time.
describe("attendance scenarios", { concurrency: 2 }, () => {
  test("simultaneous RSVPs for the last spot confirm exactly one guest and waitlist the rest", async () => {
    const [seated, ...rivals] = await accounts(5);
    for (let round = 0; round < 2; round += 1) {
      const id = await createEvent(2);
      const invite = await createLink(id);
      assert.equal(await join(id, invite, seated), "confirmed");
      for (const response of await Promise.all(rivals.map((guest) => redeem(invite, guest)))) await json(response, 200);

      const outcomes = await Promise.all(rivals.map(async (guest) => (await json(await rsvp(id, guest), 200)).rsvpStatus));
      assert.deepEqual([...outcomes].sort(), ["confirmed", "waitlisted", "waitlisted", "waitlisted"], `round ${round}`);
      assert.deepEqual(await rsvpStatuses(id, rivals), outcomes);

      // No API returns queue positions. The promoted guest must be the one stored first in line.
      const waiting = rivals.filter((_, index) => outcomes[index] === "waitlisted");
      const queue = await Promise.all(waiting.map(async (guest) => ({ guest, at: (await record(id, guest)).waitlistPosition })));
      assert.equal(new Set(queue.map(({ at }) => at)).size, 3, "each waiting guest has their own place");
      queue.sort((first, second) => first.at - second.at);
      assert.equal((await cancel(id, seated)).status, 204);
      assert.deepEqual(await rsvpStatuses(id, queue.map(({ guest }) => guest)), ["confirmed", "waitlisted", "waitlisted"]);
    }
  });

  test("each opening promotes the longest-waiting guest, who can then read earlier announcements", async () => {
    const [first, second, third, fourth, fifth, sixth] = await accounts(6);
    const id = await createEvent(1);
    const invite = await createLink(id);
    await json(await publish(id, host, boardPost), 201);
    const waiting = [second, third, fourth, fifth, sixth];
    assert.deepEqual(await joinInOrder(id, invite, [first, ...waiting]), ["confirmed", ...waiting.map(() => "waitlisted")]);
    for (const guest of waiting) await refused(await get(`/api/events/${id}/announcements`, guest), 403, "confirmed_rsvp_required");

    const promotions = [
      ["cancellation", second, async () => assert.equal((await cancel(id, first)).status, 204)],
      ["host removal", third, async () => assert.deepEqual(await json(await remove(id, second), 200), { removed: true, promotedCount: 1 })],
      ["capacity increase", fourth, async () => assert.deepEqual(await json(await setCapacity(id, 2), 200),
        { capacity: 2, promotedCount: 1, removedCount: 0 })],
    ];
    for (const [index, [name, promoted, open]] of promotions.entries()) {
      await open();
      const queue = waiting.slice(index);
      assert.deepEqual(await rsvpStatuses(id, queue), ["confirmed", ...queue.slice(1).map(() => "waitlisted")], name);
      const board = await json(await get(`/api/events/${id}/announcements`, promoted), 200);
      assert.deepEqual(board.announcements.map(({ text }) => text), [boardPost], name);
    }
    // Removing the limit confirms everyone still waiting.
    assert.deepEqual(await json(await setCapacity(id, null), 200), { capacity: null, promotedCount: 2, removedCount: 0 });
    assert.deepEqual(await rsvpStatuses(id, [fifth, sixth]), ["confirmed", "confirmed"]);
  });

  test("a new RSVP racing a cancellation never takes the spot from a waiting guest", async () => {
    const [seated, waiting, newcomer] = await accounts(3);
    for (let round = 0; round < 3; round += 1) {
      const id = await createEvent(1);
      const invite = await createLink(id);
      assert.deepEqual(await joinInOrder(id, invite, [seated, waiting]), ["confirmed", "waitlisted"]);
      await json(await redeem(invite, newcomer), 200);

      const [canceled, submitted] = await Promise.all([cancel(id, seated), rsvp(id, newcomer)]);
      assert.equal(canceled.status, 204, await canceled.text());
      assert.deepEqual(await json(submitted, 200), { rsvpStatus: "waitlisted" });
      assert.deepEqual(await rsvpStatuses(id, [waiting, newcomer]), ["confirmed", "waitlisted"], `round ${round}`);
    }
  });

  test("manual lookup matches only a sign-in email or phone, and only when a spot is open", async () => {
    const [byEmail, seated, late, rivalA, rivalB] = await accounts(5);
    // Lines 0190 to 0199 are left to announcement-emails.test.mjs, which uses fixed ones.
    const byPhone = await signInByPhone({ line: String(randomInt(100, 190)).padStart(4, "0") });
    phoneUids.push(byPhone.uid);
    const contactEmail = `contact-${randomUUID()}@example.test`;
    assert.deepEqual(await json(await send("PATCH", "/api/account/contact-email", byPhone, { contactEmail }), 200), { contactEmail });

    const id = await createEvent(2);
    for (const address of [contactEmail, `nobody-${randomUUID()}@example.test`]) {
      await refused(await addGuest(id, address), 404, "guest_unavailable");
    }
    assert.deepEqual(await stored(id, "participants"), [], "a contact address match adds no attendee");

    // Both spots are still open for accounts found by their sign-in identifier.
    assert.deepEqual(await json(await addGuest(id, byEmail.email), 200), { rsvpStatus: "confirmed" });
    assert.deepEqual(await json(await addGuest(id, byPhone.formattedPhone), 200), { rsvpStatus: "confirmed" });
    assert.deepEqual(await rsvpStatuses(id, [byEmail, byPhone]), ["confirmed", "confirmed"]);

    await refused(await addGuest(id, late.email), 409, "capacity_reached");
    assert.equal(await record(id, late), undefined);
    await refused(await get(`/api/events/${id}`, late), 404, "event_unavailable");
    await json(await setCapacity(id, 3), 200);
    assert.deepEqual(await json(await addGuest(id, late.email), 200), { rsvpStatus: "confirmed" });

    // Two manual additions can't both take one remaining spot.
    const race = await createEvent(2);
    assert.equal(await join(race, await createLink(race), seated), "confirmed");
    const added = await Promise.all([rivalA, rivalB].map(({ email }) => addGuest(race, email)));
    assert.deepEqual(added.map(({ status }) => status).sort(), [200, 409]);
    const confirmed = (await stored(race, "participants")).filter(({ rsvpStatus }) => rsvpStatus === "confirmed");
    assert.equal(confirmed.length, 2);
  });

  test("a guest who cancels rejoins at the end of the waitlist with standard access", async () => {
    const [guest, second, third] = await accounts(3);
    const id = await createEvent(1);
    const invite = await createLink(id);
    assert.deepEqual(await joinInOrder(id, invite, [guest, second, third]), ["confirmed", "waitlisted", "waitlisted"]);
    await json(await setGrants(id, guest, allGrants), 200);

    assert.equal((await cancel(id, guest)).status, 204);
    await refused(await rsvp(id, guest), 404, "event_unavailable");
    assert.equal(await join(id, invite, guest), "waitlisted");
    assert.deepEqual(await rsvpStatuses(id, [second, third, guest]), ["confirmed", "waitlisted", "waitlisted"]);

    assert.equal((await cancel(id, second)).status, 204);
    assert.deepEqual(await rsvpStatuses(id, [third, guest]), ["confirmed", "waitlisted"]);
    assert.equal((await cancel(id, third)).status, 204);
    assert.deepEqual(await rsvpStatuses(id, [guest]), ["confirmed"]);
    await assertStandardAccess(id, guest);

    // The owner can grant permission again after the new confirmation.
    await json(await setGrants(id, guest, ["postAnnouncements"]), 200);
    await json(await publish(id, guest, "Granted again"), 201);
  });

  test("a removed guest can't use any link until the host clears the block, then re-enters fresh", async () => {
    const [guest, other] = await accounts(2);
    const id = await createEvent(1);
    const links = [await createLink(id, "first"), await createLink(id, "second")];
    assert.deepEqual(await joinInOrder(id, links[0], [guest, other]), ["confirmed", "waitlisted"]);
    await json(await setGrants(id, guest, allGrants), 200);
    assert.deepEqual(await json(await remove(id, guest), 200), { removed: true, promotedCount: 1 });

    links.push(await createLink(id, "after-removal"));
    for (const link of links) await refused(await redeem(link, guest), 404, "invite_unavailable");
    await refused(await rsvp(id, guest), 404, "event_unavailable");
    await refused(await addGuest(id, guest.email), 404, "guest_unavailable");

    const { blockedGuests } = await json(await get(`/api/host/events/${id}/blocks`, host), 200);
    assert.deepEqual(blockedGuests.map((blocked) => [blocked.participantId, blocked.label]), [[participantId(guest), guest.email]]);
    const clearPath = `/api/host/events/${id}/blocks/${participantId(guest)}?blockedAt=${encodeURIComponent(blockedGuests[0].blockedAt)}`;
    for (const account of [guest, other]) await refused(await send("DELETE", clearPath, account), 404, "event_unavailable");
    await refused(await redeem(links[0], guest), 404, "invite_unavailable");
    assert.equal((await send("DELETE", clearPath, host)).status, 204);

    // Clearing restores eligibility only. The guest needs a live link and a new RSVP.
    await refused(await get(`/api/events/${id}`, guest), 404, "event_unavailable");
    assert.equal(await join(id, links[1], guest), "waitlisted");
    assert.equal((await cancel(id, other)).status, 204);
    await assertStandardAccess(id, guest);
  });

  test("a blocked guest's repeated attempts are rate-limited across links", async () => {
    const [guest] = await accounts(1);
    const id = await createEvent();
    const links = [await createLink(id, "first"), await createLink(id, "second")];
    assert.equal(await join(id, links[0], guest), "confirmed");
    await json(await remove(id, guest), 200);
    const notifications = async () => {
      const batches = await db.collection("eventEmailBatches").where("eventId", "==", id).get();
      return batches.docs.map((doc) => [doc.id, doc.data()]).sort(([a], [b]) => a.localeCompare(b));
    };
    const queued = await notifications();
    assert.equal(queued.length, 1, "only the guest's own RSVP confirmation is queued");
    // Joining used one of the ten attempts in the window.
    for (let attempt = 0; attempt < 9; attempt += 1) await refused(await redeem(links[attempt % 2], guest), 404, "invite_unavailable");
    for (const link of links) await refused(await redeem(link, guest), 429, "rate_limited");
    assert.deepEqual(await notifications(), queued, "blocked attempts notify nobody");
  });

  /** Each way the open editor loses its permission, with the answers its old requests must get. */
  const endings = [
    { name: "cancellation", end: (id, guest) => cancel(id, guest), status: 204, publish: [404, "event_unavailable"] },
    { name: "host removal", end: remove, status: 200, publish: [404, "event_unavailable"] },
    { name: "revoked grants", end: (id, guest) => setGrants(id, guest, []), status: 200, publish: [403, "posting_not_allowed"] },
  ];

  for (const { name, end, status, publish: publishRefusal } of endings) {
    test(`an open editor page can't edit or publish after ${name}, and earlier work stays`, async () => {
      const [guest] = await accounts(1);
      const id = await createEvent();
      assert.equal(await join(id, await createLink(id), guest), "confirmed");
      await json(await setGrants(id, guest, allGrants), 200);

      // The guest opens the pages and uses both permissions.
      const editorPath = `/host/events/${id}/details`;
      const [page, editor] = await Promise.all([get(`/events/${id}`, guest), get(editorPath, guest)]);
      assert.deepEqual([page.status, editor.status], [200, 200]);
      assert.ok((await page.text()).includes(`href="${editorPath}"`), "the event page links to the editor");
      await json(await editDetails(id, guest, { name: "Named by guest", location: venue }), 200);
      const image = await json(await send("POST", `/api/host/events/${id}/media`, guest, await imageForm("reference")), 201);
      const post = await json(await publish(id, guest, "Posted by guest"), 201);

      const ended = await end(id, guest);
      assert.equal(ended.status, status, await ended.text());
      const history = async () => ({
        event: (await eventRef(id).get()).data(),
        posts: await stored(id, "announcements"),
        audit: await stored(id, "auditEntries"),
        media: await stored(id, "media"),
      });
      const kept = await history();
      assert.deepEqual((await record(id, guest)).grants ?? [], [], "no grant stays stored");
      assert.equal(kept.event.name, "Named by guest");
      assert.deepEqual(kept.posts.map((saved) => [saved.id, saved.authorUid]), [[post.id, guest.uid]]);
      assert.deepEqual(kept.audit.filter(({ actorUid }) => actorUid === guest.uid).map(({ action }) => action).sort(),
        ["event_announcement_published", "event_details_updated", "event_details_updated"]);

      // Direct requests from the pages that are still open.
      await refused(await publish(id, guest, "Stale post"), ...publishRefusal);
      await refused(await editDetails(id, guest, { name: "Stale edit" }), 404, "event_unavailable");
      await refused(await send("PATCH", `/api/host/events/${id}/schedule`, guest,
        { startAt: new Date(Math.floor((Date.now() + 2 * day) / 1_000) * 1_000).toISOString() }), 404, "event_unavailable");
      for (const response of [
        await send("POST", `/api/host/events/${id}/media`, guest, await imageForm("reference")),
        await send("DELETE", `/api/host/events/${id}/media?imageId=${image.id}`, guest),
        await get(editorPath, guest),
      ]) assert.equal(response.status, 404);
      assert.deepEqual(await history(), kept, "stale requests change nothing and history stays");

      const board = await json(await get(`/api/events/${id}/announcements`, host), 200);
      assert.deepEqual(board.announcements.map(({ text }) => text), ["Posted by guest"]);
    });

    test(`edits and posts racing ${name} are saved in full or refused`, async (t) => {
      const [guest] = await accounts(1);
      const outcomes = [];
      // How long after the requests the status change starts. In the first round it starts before them.
      for (const delay of [-30, 0, 40]) {
        const id = await createEvent();
        assert.equal(await join(id, await createLink(id), guest), "confirmed");
        await json(await setGrants(id, guest, allGrants), 200);

        const [edited, posted, ended] = await Promise.all([
          setTimeout(Math.max(0, -delay)).then(() => editDetails(id, guest, { name: "Racing edit" })),
          setTimeout(Math.max(0, -delay)).then(() => publish(id, guest, "Racing post")),
          setTimeout(Math.max(0, delay)).then(() => end(id, guest)),
        ]);
        assert.equal(ended.status, status, await ended.text());
        assert.ok([200, 404].includes(edited.status), `edit: ${edited.status} ${await edited.text()}`);
        assert.ok([201, publishRefusal[0]].includes(posted.status), `post: ${posted.status} ${await posted.text()}`);
        outcomes.push(`${edited.status}/${posted.status}`);

        const [event, posts, audit] = [(await eventRef(id).get()).data(), await stored(id, "announcements"), await stored(id, "auditEntries")];
        assert.equal(event.name === "Racing edit", edited.status === 200);
        assert.equal(posts.length, posted.status === 201 ? 1 : 0);
        const byGuest = audit.filter(({ actorUid }) => actorUid === guest.uid);
        assert.equal(byGuest.length, (edited.status === 200 ? 1 : 0) + posts.length);
        await refused(await editDetails(id, guest, { name: "Too late" }), 404, "event_unavailable");
        await refused(await publish(id, guest, "Too late"), ...publishRefusal);
      }
      t.diagnostic(`edit/post statuses by round: ${outcomes.join(", ")}`);
    });
  }

  test("swapping posting for editing applies to open pages without changing the RSVP", async () => {
    const [guest] = await accounts(1);
    const id = await createEvent();
    assert.equal(await join(id, await createLink(id), guest), "confirmed");
    await refused(await publish(id, guest, "No grant yet"), 403, "posting_not_allowed");
    await json(await setGrants(id, guest, ["postAnnouncements"]), 200);
    await json(await publish(id, guest, "Allowed"), 201);
    await refused(await editDetails(id, guest, { name: "Not yet" }), 404, "event_unavailable");

    await json(await setGrants(id, guest, ["editDetails"]), 200);
    await refused(await publish(id, guest, "From the old page"), 403, "posting_not_allowed");
    assert.equal((await json(await editDetails(id, guest, { name: "Now allowed" }), 200)).name, "Now allowed");
    assert.deepEqual(await rsvpStatuses(id, [guest]), ["confirmed"]);
  });

  /** Everything a guest can request about an event. The guest needs a stored request for `pendingTrack`. */
  async function protectedViews(id, imageId, account) {
    const link = encodeURIComponent(`https://open.spotify.com/track/${pendingTrack}`);
    const responses = {
      api: await get(`/api/events/${id}`, account),
      page: await get(`/events/${id}`, account),
      image: await get(`/api/events/${id}/media/${imageId}`, account),
      board: await get(`/api/events/${id}/announcements`, account),
      publish: await publish(id, account, "Unauthorized post"),
      search: await get(`/api/events/${id}/track-search?q=song`, account),
      link: await get(`/api/events/${id}/track-link?url=${link}`, account),
      request: await send("POST", `/api/events/${id}/song-requests`, account, { trackId: pendingTrack, name: "Sam" }),
      tracklist: await get(`/api/events/${id}/tracklist`, account),
    };
    const views = {};
    for (const [name, response] of Object.entries(responses)) {
      const text = await response.text();
      const { code } = response.headers.get("content-type")?.includes("application/json") ? JSON.parse(text) : {};
      views[name] = { answer: code ? `${response.status} ${code}` : String(response.status), text };
    }
    return views;
  }

  const answers = (views) => Object.fromEntries(Object.entries(views).map(([name, { answer }]) => [name, answer]));

  function assertNoSecrets(views, imageId, label) {
    for (const [name, { text }] of Object.entries(views)) {
      for (const secret of [venue, boardPost, imageId, playlistId, "Private playlist song"]) {
        assert.ok(!text.includes(secret), `${label}: ${name} exposed ${secret}`);
      }
    }
  }

  test("every protected view follows the loss of confirmed access", async () => {
    const [canceled, removed, trimmed, waiting, undecided, staying] = await accounts(6);
    const id = await createEvent(4);
    const invite = await createLink(id);
    await json(await editDetails(id, host, { location: venue }), 200);
    await json(await publish(id, host, boardPost), 201);
    const { id: imageId } = await json(await send("POST", `/api/host/events/${id}/media`, host, await imageForm("reference")), 201);
    await seedSyncedPlaylist(id);
    await json(await send("PUT", `/api/host/events/${id}/tracklist-sharing`, host, { mode: "confirmed" }), 200);
    const confirmed = [canceled, removed, trimmed, staying];
    assert.deepEqual(await joinInOrder(id, invite, [...confirmed, waiting]), [...confirmed.map(() => "confirmed"), "waitlisted"]);
    await json(await redeem(invite, undecided), 200);
    for (const guest of confirmed) await seedRequest(id, guest, pendingTrack);

    // A confirmed guest passes every access check. Search and pasted links then stop at the placeholder
    // Spotify credentials, and the repeated song request is answered from the stored one.
    const open = {
      api: "200", page: "200", image: "200", board: "200", publish: "403 posting_not_allowed",
      // Passing the access check reaches Spotify, which refuses the placeholder credentials the suites run with.
      search: "503 spotify_unavailable", link: "503 spotify_unavailable", request: "200", tracklist: "200",
    };
    await Promise.all(confirmed.map(async (guest) => {
      const views = await protectedViews(id, imageId, guest);
      assert.deepEqual(answers(views), open);
      for (const secret of [venue, boardPost, imageId, playlistId]) assert.ok(views.page.text.includes(secret), `page shows ${secret}`);
      assert.ok(views.tracklist.text.includes(playlistId));
    }));

    const needsRsvp = "403 confirmed_rsvp_required";
    const unconfirmed = {
      api: "200", page: "200", image: "404 media_not_found", board: needsRsvp, publish: needsRsvp,
      search: needsRsvp, link: needsRsvp, request: needsRsvp, tracklist: needsRsvp,
    };
    await Promise.all([waiting, undecided].map(async (guest) => {
      const views = await protectedViews(id, imageId, guest);
      assert.deepEqual(answers(views), unconfirmed);
      assertNoSecrets(views, imageId, "unconfirmed");
    }));

    // Leave through all three paths. The waiting guest cancels first so nobody is promoted.
    assert.equal((await cancel(id, waiting)).status, 204);
    assert.equal((await cancel(id, canceled)).status, 204);
    await json(await remove(id, removed), 200);
    assert.equal((await json(await setCapacity(id, 1, [trimmed]), 200)).removedCount, 1);
    const gone = "404 event_unavailable";
    const closed = {
      api: gone, page: "404", image: "404 media_not_found", board: gone, publish: gone,
      search: gone, link: gone, request: gone, tracklist: gone,
    };
    await Promise.all(Object.entries({ canceled, removed, trimmed, waiting }).map(async ([label, guest]) => {
      const views = await protectedViews(id, imageId, guest);
      assert.deepEqual(answers(views), closed, label);
      assertNoSecrets(views, imageId, label);
    }));

    // Listing the event gives a former guest the limited preview only, and a removed guest nothing.
    await json(await send("PATCH", `/api/host/events/${id}/listing`, host, { listed: true }), 200);
    const preview = await protectedViews(id, imageId, canceled);
    assert.deepEqual(answers(preview), { ...closed, api: "200", page: "200" });
    assert.equal(JSON.parse(preview.api.text).role, "preview");
    assertNoSecrets(preview, imageId, "preview");
    for (const guest of [removed, trimmed]) assert.deepEqual(answers(await protectedViews(id, imageId, guest)), closed);
    assert.deepEqual(answers(await protectedViews(id, imageId, staying)), open, "another guest keeps access");
  });

  test("request counts drop when guests leave, and the synced playlist stays", async () => {
    const [canceled, removed, staying] = await accounts(3);
    const id = await createEvent();
    const invite = await createLink(id);
    const guests = [canceled, removed, staying];
    assert.deepEqual(await joinInOrder(id, invite, guests), ["confirmed", "confirmed", "confirmed"]);
    await seedSyncedPlaylist(id);
    for (const guest of guests) await seedRequest(id, guest, pendingTrack);
    await seedRequest(id, canceled, soloTrack);
    for (const guest of [canceled, removed]) await seedRequest(id, guest, playlistTrack);

    const counts = async () => {
      const { review, onPlaylist, tracklistSynced, totalRequests } =
        await json(await get(`/api/host/events/${id}/track-requests`, host), 200);
      assert.equal(tracklistSynced, true);
      const { requests } = await json(await get(`/api/host/events/${id}/song-requests`, host), 200);
      assert.equal(requests.length, totalRequests, "the owner's request list agrees with the counts");
      return {
        review: review.map(({ trackId, requestCount }) => [trackId, requestCount]),
        onPlaylist: onPlaylist.map(({ trackId, requestCount }) => [trackId, requestCount]),
        totalRequests,
      };
    };
    const playlist = async () => ({
      shown: await json(await get(`/api/events/${id}/tracklist`, host), 200),
      event: (({ spotifyPlaylist, spotifyTracklist }) => ({ spotifyPlaylist, spotifyTracklist }))((await eventRef(id).get()).data()),
      parts: await stored(id, "tracklistParts"),
    });
    const synced = await playlist();
    assert.deepEqual(synced.shown.tracklist.map((track) => track.id), [playlistTrack]);
    assert.deepEqual(await counts(), {
      review: [[pendingTrack, 3], [soloTrack, 1]], onPlaylist: [[playlistTrack, 2]], totalRequests: 6,
    });

    assert.equal((await cancel(id, canceled)).status, 204);
    assert.deepEqual(await counts(), { review: [[pendingTrack, 2]], onPlaylist: [[playlistTrack, 1]], totalRequests: 3 });
    await json(await remove(id, removed), 200);
    assert.deepEqual(await counts(), { review: [[pendingTrack, 1]], onPlaylist: [], totalRequests: 1 });
    assert.deepEqual(await playlist(), synced, "a track with no requests left stays on the playlist");

    // Rejoining doesn't bring the earlier requests back.
    assert.equal(await join(id, invite, canceled), "confirmed");
    assert.equal((await counts()).totalRequests, 1);
  });

  test("a cancellation racing a host removal leaves the guest out, or unchanged and safe to retry", async (t) => {
    const [guest] = await accounts(1);
    const outcomes = [];
    for (let round = 0; round < 2; round += 1) {
      const id = await createEvent();
      assert.equal(await join(id, await createLink(id), guest), "confirmed");
      const statuses = (await Promise.all([cancel(id, guest), remove(id, guest)])).map((response) => response.status);
      outcomes.push(statuses.join("/"));

      // The emulator can abort both transactions on a lock timeout. Then nothing may have changed.
      const saved = await record(id, guest);
      if (statuses.every((status) => status === 503)) {
        assert.deepEqual([saved.membershipStatus, saved.rsvpStatus], ["active", "confirmed"]);
        await json(await remove(id, guest), 200);
      } else {
        assert.ok(["canceled", "removed"].includes(saved.membershipStatus), `${statuses}: ${saved.membershipStatus}`);
      }
      assert.equal((await record(id, guest)).rsvpStatus, "none");
      await refused(await get(`/api/events/${id}`, guest), 404, "event_unavailable");
    }
    t.diagnostic(`cancel/remove statuses by round: ${outcomes.join(", ")}`);
  });
});

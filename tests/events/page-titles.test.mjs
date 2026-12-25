// Page titles (#170). Every page gets a title ending in "| Taal". The event page names the event only for
// viewers the page itself would show it to; everyone else gets the same response as for a missing event.
//
// State changes go through the real APIs. Firestore is written directly only to approve the host account.
import assert from "node:assert/strict";
import { createHash, randomBytes, randomUUID } from "node:crypto";
import { readFile } from "node:fs/promises";
import process from "node:process";
import { after, before, test } from "node:test";
import { URL } from "node:url";
import { initializeApp } from "firebase-admin/app";
import { getFirestore } from "firebase-admin/firestore";
import { appOrigin, signIn } from "./emulator-session.mjs";

process.env.FIRESTORE_EMULATOR_HOST = "127.0.0.1:8080";
const db = getFirestore(initializeApp({ projectId: "demo-taal" }, "page-titles"));

// A name that appears nowhere else, so any copy of it in a response is a leak.
const eventName = `Lantern Orchard ${randomBytes(6).toString("hex")}`;
const notFoundText = "404: This page could not be found.";
const day = 24 * 60 * 60 * 1_000;
const s = {};

before(async () => {
  s.host = await signIn();
  s.profileId = randomUUID();
  await db.collection("hostAccounts").doc(s.host.uid).create({ profileId: s.profileId, displayName: "Title Host" });
  s.eventId = await createEvent(s.host, eventName);
  s.missingId = await missingEventId();
  // The 404 for an address with no route, which hidden, missing and malformed events must match. Every 404's HTML
  // carries the root title, and its router payload carries Next.js's "404: This page could not be found."
  const generic = await load("/no-such-page", await signIn());
  assert.equal(generic.status, 404);
  assert.ok(generic.payload.includes(notFoundText), "the router payload carries the 404 title");
  s.notFoundTitle = generic.title;
  s.invite = await createInvite(s.eventId, "orchard");
});

after(async () => {
  if (s.host) await db.collection("hostAccounts").doc(s.host.uid).delete();
  for (const id of [s.eventId, s.listedId, s.fullId, s.symbolsId].filter(Boolean)) {
    const invites = await db.collection("eventInvites").where("eventId", "==", id).get();
    await Promise.all([db.recursiveDelete(db.collection("events").doc(id)), ...invites.docs.map((doc) => doc.ref.delete())]);
  }
});

function get(path, account, headers = {}) {
  return fetch(appOrigin + path, { redirect: "manual", headers: { ...(account && { cookie: account.cookie }), ...headers } });
}

function send(method, path, account, body) {
  return fetch(appOrigin + path, {
    method,
    headers: { origin: appOrigin, cookie: account.cookie, ...(body !== undefined && { "content-type": "application/json" }) },
    body: body === undefined ? undefined : JSON.stringify(body),
  });
}

async function json(response, status) {
  const text = await response.text();
  assert.equal(response.status, status, text);
  return text ? JSON.parse(text) : null;
}

async function createEvent(host, name, capacity = null) {
  const body = { requestId: randomUUID(), name, startAt: null, capacity };
  return (await json(await send("POST", "/api/host/events", host, body), 201)).eventId;
}

/** An event ID in the app's format that no event uses. */
async function missingEventId() {
  const id = `event-${randomBytes(32).toString("hex")}`;
  assert.equal((await db.collection("events").doc(id).get()).exists, false);
  return id;
}

async function createInvite(eventId, slug) {
  const expiresAt = new Date(Math.floor((Date.now() + day) / 1_000) * 1_000).toISOString();
  const link = await json(await send("POST", `/api/host/events/${eventId}/invites`, s.host, { slug, expiresAt }), 201);
  return `${link.slug}-${link.token}`;
}

async function joinAsGuest(eventId = s.eventId, invite = s.invite) {
  const guest = await signIn();
  await json(await send("POST", "/api/invites/redeem", guest, { invite }), 200);
  await json(await send("POST", `/api/events/${eventId}/rsvp`, guest), 200);
  return guest;
}

const participantId = (account) => createHash("sha256").update(account.uid).digest("hex");

const decode = (text) => text.replaceAll("&amp;", "&").replaceAll("&#x27;", "'").replaceAll("&quot;", "\"")
  .replaceAll("&lt;", "<").replaceAll("&gt;", ">");

/** Loads a page as a browser would, and as the router does on a soft navigation or refresh. */
async function load(path, account) {
  const page = await get(path, account);
  const html = await page.text();
  // For an address with no route, Next.js puts its own 404 title in the HTML next to the root title.
  const titles = [...html.matchAll(/<title>([^<]*)<\/title>/g)].map((match) => decode(match[1]))
    .filter((title) => title !== notFoundText);
  assert.ok(titles.length <= 1, `${path} has ${titles.length} titles`);
  // The router's own request. Next.js answers a first try with a redirect to the URL with its cache key.
  let rsc = await get(path, account, { rsc: "1" });
  if (rsc.status === 307) {
    const target = new URL(rsc.headers.get("location"), appOrigin);
    rsc = await get(target.pathname + target.search, account, { rsc: "1" });
  }
  assert.match(rsc.headers.get("content-type") ?? "", /text\/x-component/, `${path} router payload`);
  const payload = await rsc.text();
  return { status: page.status, location: page.headers.get("location"), title: titles[0], html, rscStatus: rsc.status, payload };
}

async function assertTitle(path, account, title) {
  const page = await load(path, account);
  assert.equal(page.status, 200, `${path} ${page.location ?? ""}`);
  assert.equal(page.title, title, path);
  return page;
}

/**
 * The viewer gets a 404, and neither the HTML nor the router payload contains the event's name. The event page's
 * 404 must also have the default 404 title.
 */
async function assertHidden(path, account, label, title = s.notFoundTitle) {
  const page = await load(path, account);
  assert.equal(page.status, 404, `${label} ${page.location ?? ""}`);
  if (title !== null) assert.equal(page.title, title, label);
  assert.ok(!page.html.includes(eventName), `${label}: the HTML names the event`);
  assert.ok(!page.payload.includes(eventName), `${label}: the router payload names the event`);
  return page;
}

test("each page has a descriptive title ending in | Taal", async () => {
  const event = `/host/events/${s.eventId}`;
  const pages = [
    ["/account", "Account | Taal"],
    ["/host/events", "Host events | Taal"],
    [`${event}/blocks`, "Blocked accounts | Taal"],
    [`${event}/capacity`, "Guests and capacity | Taal"],
    [`${event}/details`, "Edit event details | Taal"],
    [`${event}/invites`, "Guest invites | Taal"],
    [`${event}/media`, "Manage event images | Taal"],
    [`${event}/schedule`, "Edit event start | Taal"],
    [`${event}/song-requests`, "Song request settings | Taal"],
    [`${event}/song-requests/review`, "Review song requests | Taal"],
    [`${event}/spotify-playlist`, "Spotify playlist | Taal"],
    [`${event}/tracklist-sharing`, "Share the tracklist | Taal"],
    [`/hosts/${s.profileId}`, "Host profile | Taal"],
    ["/", "Taal"],
  ];
  for (const [path, title] of pages) {
    const page = await assertTitle(path, s.host, title);
    if (path.startsWith(event)) assert.ok(!page.title.includes(eventName), `${path} names the event in its title`);
  }

  await assertTitle("/", undefined, "Taal");
  await assertTitle(`/events/${s.eventId}`, undefined, "Sign in to view the event | Taal");
  await assertTitle(`/hosts/${s.profileId}`, undefined, "Host profile | Taal");
});

test("the project owner's host invitations page has a title", {
  skip: !process.env.TAAL_TEST_PROJECT_OWNER_SESSION_FILE && "Set TAAL_TEST_PROJECT_OWNER_SESSION_FILE to an emulator owner session.",
}, async () => {
  const owner = JSON.parse(await readFile(process.env.TAAL_TEST_PROJECT_OWNER_SESSION_FILE, "utf8"));
  await assertTitle("/host/invitations", owner, "Host invitations | Taal");
});

test("the guest invite page keeps its title and referrer and robots rules", async () => {
  const page = await assertTitle(`/invite/${s.invite}`, undefined, "Guest invite | Taal");
  assert.match(page.html, /<meta name="referrer" content="no-referrer"\/>/);
  assert.match(page.html, /<meta name="robots" content="noindex, nofollow"\/>/);
  assert.ok(!page.html.includes(eventName));
});

test("the event page names the event for its host and confirmed guests", async () => {
  const guest = await joinAsGuest();
  for (const account of [s.host, guest]) {
    const page = await assertTitle(`/events/${s.eventId}`, account, `${eventName} | Taal`);
    assert.equal(page.rscStatus, 200);
    assert.ok(page.payload.includes(eventName), "the router payload carries the title");
  }
});

test("an event name with replacement patterns appears unchanged in the title", async () => {
  const name = "Big $$ Night, $& Carry, $' Later, $` Now, %s";
  s.symbolsId = await createEvent(s.host, name);
  await assertTitle(`/events/${s.symbolsId}`, s.host, `${name} | Taal`);
});

test("the event page names the event for a waitlisted guest", async () => {
  const name = `Full ${eventName}`;
  s.fullId = await createEvent(s.host, name, 1);
  const invite = await createInvite(s.fullId, "full");
  await joinAsGuest(s.fullId, invite);
  const waitlisted = await joinAsGuest(s.fullId, invite);
  const guest = await db.collection("events").doc(s.fullId).collection("participants").doc(participantId(waitlisted)).get();
  assert.equal(guest.get("rsvpStatus"), "waitlisted");
  await assertTitle(`/events/${s.fullId}`, waitlisted, `${name} | Taal`);
});

test("a signed-out visitor sees a sign-in title for real and missing events alike", async () => {
  const real = await assertTitle(`/events/${s.eventId}`, undefined, "Sign in to view the event | Taal");
  const missing = await assertTitle(`/events/${s.missingId}`, undefined, "Sign in to view the event | Taal");
  for (const page of [real, missing]) {
    assert.ok(!page.html.includes(eventName));
    assert.ok(!page.payload.includes(eventName));
  }
});

test("hidden and missing events get the same 404 for a signed-in non-guest", async () => {
  const stranger = await signIn();
  const hidden = await assertHidden(`/events/${s.eventId}`, stranger, "private event");
  const missing = await assertHidden(`/events/${s.missingId}`, stranger, "missing event");
  assert.equal(hidden.title, missing.title);
  const malformed = await assertHidden("/events/not-an-event-id", stranger, "malformed event ID");
  for (const page of [hidden, missing, malformed]) {
    assert.ok(page.payload.includes(notFoundText), "the event page's 404 keeps the default 404 title");
  }

  for (const sub of ["blocks", "capacity", "details", "invites", "media", "schedule", "song-requests",
    "song-requests/review", "spotify-playlist", "tracklist-sharing"]) {
    // Host pages keep their 404 unchanged: compare a hidden event with a missing one.
    const other = await assertHidden(`/host/events/${s.eventId}/${sub}`, stranger, `${sub} as a non-owner`, null);
    await assertHidden(`/host/events/${s.missingId}/${sub}`, s.host, `${sub} for a missing event`, other.title);
    assert.ok(!other.title?.includes("|"), `${sub} 404 uses the page's own title`);
  }
});

test("a guest who cancels loses the name from the title", async () => {
  const guest = await joinAsGuest();
  await assertTitle(`/events/${s.eventId}`, guest, `${eventName} | Taal`);
  assert.equal((await send("DELETE", `/api/events/${s.eventId}/rsvp`, guest)).status, 204);
  await assertHidden(`/events/${s.eventId}`, guest, "canceled guest");
});

test("a removed guest, who is then blocked from rejoining, never sees the name", async () => {
  const guest = await joinAsGuest();
  await assertTitle(`/events/${s.eventId}`, guest, `${eventName} | Taal`);
  await json(await send("DELETE", `/api/host/events/${s.eventId}/guests/${participantId(guest)}`, s.host), 200);
  await assertHidden(`/events/${s.eventId}`, guest, "removed guest");

  assert.equal((await send("POST", "/api/invites/redeem", guest, { invite: s.invite })).status, 404);
  await assertHidden(`/events/${s.eventId}`, guest, "blocked guest after trying the invite again");
});

test("a listed event's name appears in the title of its preview", async () => {
  const name = `Listed ${eventName}`;
  s.listedId = await createEvent(s.host, name);
  await json(await send("PATCH", `/api/host/events/${s.listedId}/listing`, s.host, { listed: true }), 200);
  const viewer = await signIn();
  await assertTitle(`/events/${s.listedId}`, viewer, `${name} | Taal`);
});

// Pre-pilot verification for #104: discovery and invite access scenarios from mvp-architecture.md
// "First acceptance checks", run as one journey against a single synthetic event. Each test is one
// scenario and depends on the state the earlier tests leave behind, so run the file as a whole.
//
// State changes go through the real APIs as the host. Firestore is written directly only where the
// API cannot act, and each place says so: approving the host account (trusted provisioning) and moving
// an invite's expiration into the past (the API refuses past expirations).
import assert from "node:assert/strict";
import { Blob } from "node:buffer";
import { createHash, randomUUID } from "node:crypto";
import process from "node:process";
import { after, test } from "node:test";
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
const emailBatches = (eventId) => db.collection("eventEmailBatches").where("eventId", "==", eventId);

const eventName = "Access scenario event";
const privateVenue = "Private scenario venue";
const day = 24 * 60 * 60 * 1_000;
const iso = (ms) => new Date(Math.floor(ms / 1_000) * 1_000).toISOString();

/** Shared journey state, filled in as the scenarios run. */
const s = { links: {} };

after(async () => {
  if (s.host) await db.collection("hostAccounts").doc(s.host.uid).delete();
  if (!s.eventId) return;
  const [invites, batches] = await Promise.all([
    db.collection("eventInvites").where("eventId", "==", s.eventId).get(),
    emailBatches(s.eventId).get(),
  ]);
  await Promise.all([
    db.recursiveDelete(db.collection("events").doc(s.eventId)),
    ...[...invites.docs, ...batches.docs].map((doc) => doc.ref.delete()),
    ...(s.waitlisted ? [db.collection("guestContacts").doc(s.waitlisted.uid).delete()] : []),
    bucket.deleteFiles({ prefix: `events/${s.eventId}/` }),
  ]);
});

function get(path, account, headers = {}) {
  return fetch(appOrigin + path, { redirect: "manual", headers: { ...(account && { cookie: account.cookie }), ...headers } });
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

const participantId = (account) => createHash("sha256").update(account.uid).digest("hex");
const membership = async (account) =>
  (await db.collection("events").doc(s.eventId).collection("participants").doc(participantId(account)).get()).data();
const inviteRecord = async (link) => (await db.collection("eventInvites").doc(link.token).get()).data();
const segment = (link) => `${link.slug}-${link.token}`;

function createLink(slug, expiresAt) {
  return send("POST", `/api/host/events/${s.eventId}/invites`, s.host, { slug, ...(expiresAt && { expiresAt }) });
}
const redeem = (link, account) => send("POST", "/api/invites/redeem", account, { invite: segment(link) });
const reschedule = (startAt) => send("PATCH", `/api/host/events/${s.eventId}/schedule`, s.host, { startAt });

/** The API refuses past expirations, so tests that need an expired link move it in Firestore. */
async function expireInFirestore(link) {
  await db.collection("eventInvites").doc(link.token).update({ expiresAt: Timestamp.fromMillis(Date.now() - 1_000) });
}

/**
 * What one viewer can reach of the event: homepage and host profile listings, the ordinary event page,
 * the event API, and direct requests for the banner (event photo) and a private reference image.
 */
async function reach(viewer) {
  const eventPath = `/events/${s.eventId}`;
  const [home, profile, page, api, banner, reference] = await Promise.all([
    get("/", viewer), get(`/hosts/${s.profileId}`, viewer), get(eventPath, viewer), get(`/api${eventPath}`, viewer),
    get(`/api${eventPath}/media/${s.photo.id}`, viewer), get(`/api${eventPath}/media/${s.reference.id}`, viewer),
  ]);
  const [homeHtml, profileHtml, pageHtml, apiText] = await Promise.all([home.text(), profile.text(), page.text(), api.text()]);
  const listed = (html) => html.includes(`href="${eventPath}"`);
  // Other suites may have listings of their own, so read the marker from this event's card only.
  const locked = (html) => html.split("<li").some((card) => card.includes(`href="${eventPath}"`) && card.includes("Locked · Invitation required"));
  return {
    homeStatus: home.status, homeListed: listed(homeHtml), homeLocked: locked(homeHtml), homeHtml,
    profileStatus: profile.status, profileListed: listed(profileHtml), profileLocked: locked(profileHtml), profileHtml,
    pageStatus: page.status, pageHtml,
    apiStatus: api.status, api: api.status === 200 ? JSON.parse(apiText) : null, apiText,
    bannerStatus: banner.status, referenceStatus: reference.status,
  };
}

function assertNothingProtected(view, label) {
  for (const text of [view.homeHtml, view.profileHtml, view.pageHtml, view.apiText]) {
    for (const secret of [eventName, privateVenue, s.photo.id, s.reference.id]) {
      assert.ok(!text.includes(secret), `${label}: response exposed ${secret}`);
    }
  }
}

test("setup: an approved host creates a TBA event with a photo, a reference image, and a listing", async () => {
  s.host = await signIn();
  s.profileId = randomUUID();
  // Direct write: host approval is provisioned by trusted administration and has no API.
  await db.collection("hostAccounts").doc(s.host.uid).create({ profileId: s.profileId, displayName: "Scenario Host" });

  s.creation = { requestId: randomUUID(), name: eventName, startAt: null, capacity: null };
  const created = await json(await send("POST", "/api/host/events", s.host, s.creation), 201);
  s.eventId = created.eventId;
  assert.equal(created.startAt, null);
  await json(await send("PATCH", `/api/host/events/${s.eventId}/details`, s.host, { location: privateVenue }), 200);

  const image = await sharp({ create: { width: 20, height: 10, channels: 3, background: "#369" } }).png().toBuffer();
  for (const kind of ["photo", "reference"]) {
    const body = new globalThis.FormData();
    body.set("kind", kind);
    body.set("image", new Blob([image], { type: "image/png" }), "scenario.png");
    s[kind] = await json(await send("POST", `/api/host/events/${s.eventId}/media`, s.host, body), 201);
  }
  assert.deepEqual(await json(await send("PATCH", `/api/host/events/${s.eventId}/listing`, s.host, { listed: true }), 200),
    { listed: true });
});

test("invites: a TBA event needs an entered expiration, which stays fixed when the start is announced", async () => {
  const missing = await json(await createLink("tba-default"), 400);
  assert.equal(missing.code, "expiration_required");

  s.manualTbaExpiry = iso(Date.now() + 3 * day);
  s.links.tba = await json(await createLink("tba-manual", s.manualTbaExpiry), 201);
  assert.equal(s.links.tba.expirationMode, "manual");
  assert.equal(s.links.tba.expiresAt, s.manualTbaExpiry);

  s.start1 = iso(Date.now() + 2 * day);
  assert.deepEqual(await json(await reschedule(s.start1), 200), { startAt: s.start1 });
  assert.equal((await inviteRecord(s.links.tba)).expiresAt.toDate().toISOString(), s.manualTbaExpiry);
});

test("invites: a default link expires at the start, a manual one at its own time, and both redeem in parallel", async () => {
  s.manualExpiry = iso(Date.now() + 5 * day);
  [s.links.a, s.links.b] = await Promise.all([
    createLink("party-a").then((response) => json(response, 201)),
    createLink("party-b", s.manualExpiry).then((response) => json(response, 201)),
  ]);
  assert.deepEqual([s.links.a.expirationMode, s.links.a.expiresAt], ["event-start", s.start1]);
  assert.deepEqual([s.links.b.expirationMode, s.links.b.expiresAt], ["manual", s.manualExpiry]);
  assert.notEqual(s.links.a.token, s.links.b.token);

  [s.member, s.blocked, s.outsider] = await Promise.all([signIn(), signIn(), signIn()]);
  const redeemed = await Promise.all([redeem(s.links.a, s.member), redeem(s.links.b, s.blocked)]);
  for (const response of redeemed) assert.deepEqual(await json(response, 200), { eventId: s.eventId });
  assert.deepEqual(await json(await send("POST", `/api/events/${s.eventId}/rsvp`, s.member), 200), { rsvpStatus: "confirmed" });
  assert.equal((await membership(s.blocked)).membershipStatus, "active");
});

test("access while listed: signed-out, verified non-member, member, and blocked accounts", async () => {
  // The host removes one guest, which blocks that account for this event.
  assert.deepEqual(await json(await send("DELETE", `/api/host/events/${s.eventId}/guests/${participantId(s.blocked)}`, s.host), 200),
    { removed: true, promotedCount: 0 });

  const signedOut = await reach(null);
  assert.equal(signedOut.homeStatus, 200);
  assert.match(signedOut.homeHtml, /Sign in to Taal/);
  // Both sign-in methods are offered. A first sign-in creates the account; the page has no separate sign-up wording.
  assert.match(signedOut.homeHtml, /Continue with Google/);
  assert.match(signedOut.homeHtml, /Get a code by text/);
  assert.match(signedOut.profileHtml, /Sign in to view the host profile/);
  assert.match(signedOut.pageHtml, /Sign in to view the event/);
  assert.deepEqual([signedOut.apiStatus, signedOut.bannerStatus, signedOut.referenceStatus], [401, 401, 401]);
  assertNothingProtected(signedOut, "signed out");

  const outsider = await reach(s.outsider);
  assert.deepEqual([outsider.homeListed, outsider.profileListed], [true, true]);
  assert.deepEqual([outsider.homeLocked, outsider.profileLocked], [true, true]);
  assert.equal(outsider.pageStatus, 200);
  assert.match(outsider.pageHtml, /This event is locked/);
  assert.equal(outsider.api.role, "preview");
  assert.equal(outsider.api.banner.id, s.photo.id);
  assert.deepEqual([outsider.bannerStatus, outsider.referenceStatus], [200, 404]);
  for (const text of [outsider.pageHtml, outsider.apiText, outsider.homeHtml, outsider.profileHtml]) {
    assert.ok(!text.includes(privateVenue) && !text.includes(s.reference.id), "preview exposed private details");
  }

  const member = await reach(s.member);
  assert.deepEqual([member.homeListed, member.profileListed, member.pageStatus], [true, true, 200]);
  assert.deepEqual([member.homeLocked, member.profileLocked], [false, false]);
  assert.ok(member.pageHtml.includes(privateVenue), "a confirmed member sees the full event page");
  assert.deepEqual([member.api.role, member.api.rsvpStatus, member.api.details.location], ["guest", "confirmed", privateVenue]);
  assert.deepEqual([member.bannerStatus, member.referenceStatus], [200, 200]);

  const blocked = await reach(s.blocked);
  assert.deepEqual([blocked.homeStatus, blocked.homeListed], [200, false]);
  assert.deepEqual([blocked.profileStatus, blocked.profileListed], [200, false]);
  assert.match(blocked.profileHtml, /Scenario Host/);
  assert.deepEqual([blocked.pageStatus, blocked.apiStatus, blocked.bannerStatus, blocked.referenceStatus], [404, 404, 404, 404]);
  assertNothingProtected(blocked, "blocked");
});

test("a blocked account can't redeem any link for the event", async () => {
  for (const link of [s.links.a, s.links.b, s.links.tba]) assert.equal((await redeem(link, s.blocked)).status, 404);
  const record = await membership(s.blocked);
  assert.deepEqual([record.membershipStatus, record.rsvpStatus], ["removed", "none"]);
  assert.ok(record.blockedAt);
});

test("access while hidden: no preview or listings for non-members, members keep access, a live invite still works", async () => {
  assert.deepEqual(await json(await send("PATCH", `/api/host/events/${s.eventId}/listing`, s.host, { listed: false }), 200),
    { listed: false });

  const outsider = await reach(s.outsider);
  assert.deepEqual([outsider.homeListed, outsider.profileListed], [false, false]);
  assert.deepEqual([outsider.pageStatus, outsider.apiStatus, outsider.bannerStatus, outsider.referenceStatus], [404, 404, 404, 404]);
  assertNothingProtected(outsider, "hidden, non-member");

  const signedOut = await reach(null);
  assert.deepEqual([signedOut.apiStatus, signedOut.bannerStatus, signedOut.referenceStatus], [401, 401, 401]);
  assertNothingProtected(signedOut, "hidden, signed out");

  const blocked = await reach(s.blocked);
  assert.deepEqual([blocked.profileStatus, blocked.profileListed, blocked.pageStatus, blocked.bannerStatus], [200, false, 404, 404]);
  assertNothingProtected(blocked, "hidden, blocked");

  const member = await reach(s.member);
  assert.deepEqual([member.pageStatus, member.api.role, member.bannerStatus, member.referenceStatus], [200, "guest", 200, 200]);

  // The outsider joins through the live TBA-era link while the event is hidden.
  assert.deepEqual(await json(await redeem(s.links.tba, s.outsider), 200), { eventId: s.eventId });
  s.lateGuest = s.outsider;
  const joined = await reach(s.lateGuest);
  assert.deepEqual([joined.pageStatus, joined.api.role, joined.api.rsvpStatus, joined.bannerStatus], [200, "guest", "none", 200]);
  // Membership without a confirmed RSVP gives no exact details or reference images.
  assert.equal(joined.referenceStatus, 404);
  for (const text of [joined.pageHtml, joined.apiText]) {
    assert.ok(!text.includes(privateVenue) && !text.includes(s.reference.id), "unconfirmed member saw private details");
  }
});

test("redeeming again gives one membership and leaves the active RSVP unchanged", async () => {
  const before = await membership(s.member);
  const again = await Promise.all([redeem(s.links.a, s.member), redeem(s.links.b, s.member)]);
  for (const response of again) assert.deepEqual(await json(response, 200), { eventId: s.eventId });
  const afterwards = await membership(s.member);
  assert.deepEqual(afterwards, before);
  assert.equal(afterwards.rsvpStatus, "confirmed");
  const members = await db.collection("events").doc(s.eventId).collection("participants").where("uid", "==", s.member.uid).get();
  assert.equal(members.size, 1);
});

test("rescheduling before expiry moves only default links, and a disabled link stays disabled", async () => {
  s.links.disabled = await json(await createLink("party-disabled"), 201);
  const disabled = await json(await send("PATCH", `/api/host/events/${s.eventId}/invites`, s.host, { token: s.links.disabled.token }), 200);
  assert.ok(disabled.disabledAt);

  s.start2 = iso(Date.now() + 4 * day);
  await json(await reschedule(s.start2), 200);
  const expiry = async (link) => (await inviteRecord(link)).expiresAt.toDate().toISOString();
  assert.equal(await expiry(s.links.a), s.start2, "default link follows the new start");
  assert.equal(await expiry(s.links.b), s.manualExpiry, "manual link keeps its expiration");
  assert.equal(await expiry(s.links.tba), s.manualTbaExpiry, "manual TBA-era link keeps its expiration");
  assert.equal((await inviteRecord(s.links.disabled)).disabledAt.toDate().toISOString(), disabled.disabledAt);

  const [fresh, other] = await Promise.all([signIn(), signIn()]);
  assert.equal((await redeem(s.links.disabled, fresh)).status, 404, "disabled link refused after reschedule");
  assert.equal((await redeem(s.links.a, other)).status, 200, "other links keep working");
});

test("rescheduling at or after a default link's expiry leaves it expired", async () => {
  s.links.lapsed = await json(await createLink("party-lapsed"), 201);
  await expireInFirestore(s.links.lapsed);
  const lapsedAt = (await inviteRecord(s.links.lapsed)).expiresAt.toMillis();

  s.start3 = iso(Date.now() + 6 * day);
  await json(await reschedule(s.start3), 200);
  assert.equal((await inviteRecord(s.links.lapsed)).expiresAt.toMillis(), lapsedAt);
  assert.equal((await inviteRecord(s.links.a)).expiresAt.toDate().toISOString(), s.start3);
  assert.equal((await redeem(s.links.lapsed, await signIn())).status, 404);
});

test("the readable path alone, or with another link's token, grants nothing", async () => {
  const guest = await signIn();
  const attempts = [
    send("POST", "/api/invites/redeem", guest, { invite: s.links.b.slug }),
    redeem({ ...s.links.b, slug: "other-slug" }, guest),
  ];
  for (const response of await Promise.all(attempts)) assert.equal((await json(response, 404)).code, "invite_unavailable");
  assert.equal(await membership(guest), undefined);

  const page = await get(`/invite/${s.links.b.slug}`);
  assert.equal(page.status, 404);
  assert.doesNotMatch(await page.text(), /Continue with Google|Get a code by text/);
});

test("guests keep access through the ordinary URL after their link expires or is disabled", async () => {
  // The late guest joined through the link disabled below. Its RSVP and grant must outlive the link.
  assert.deepEqual(await json(await send("POST", `/api/events/${s.eventId}/rsvp`, s.lateGuest), 200), { rsvpStatus: "confirmed" });
  await json(await send("PUT", `/api/host/events/${s.eventId}/guests/${participantId(s.lateGuest)}/permissions`, s.host,
    { grants: ["editDetails"] }), 200);
  const before = await membership(s.lateGuest);
  assert.deepEqual(before.grants, ["editDetails"]);
  // The member joined through the default link expired below.
  await json(await send("PUT", `/api/host/events/${s.eventId}/guests/${participantId(s.member)}/permissions`, s.host,
    { grants: ["postAnnouncements"] }), 200);
  const memberBefore = await membership(s.member);
  assert.deepEqual(memberBefore.grants, ["postAnnouncements"]);
  await expireInFirestore(s.links.a);
  await json(await send("PATCH", `/api/host/events/${s.eventId}/invites`, s.host, { token: s.links.tba.token }), 200);
  const [member, late] = await Promise.all([reach(s.member), reach(s.lateGuest)]);
  assert.deepEqual([member.pageStatus, member.api.role, member.api.rsvpStatus], [200, "guest", "confirmed"]);
  assert.deepEqual([late.pageStatus, late.api.role, late.api.rsvpStatus], [200, "guest", "confirmed"]);
  assert.deepEqual(await membership(s.lateGuest), before);
  assert.deepEqual(await membership(s.member), memberBefore);
  // The manual link stays live for new guests while the others are expired or disabled.
  assert.equal((await redeem(s.links.b, await signIn())).status, 200);
});

test("invalid, expired, and disabled links show the unavailable page without asking for sign-in", async () => {
  const unavailable = ["not-a-real-link", `party-a-${"x".repeat(43)}`, segment(s.links.a), segment(s.links.lapsed),
    segment(s.links.disabled), segment(s.links.tba), `other-slug-${s.links.b.token}`];
  for (const path of unavailable) {
    const response = await get(`/invite/${path}`);
    assert.equal(response.status, 404, path);
    const html = await response.text();
    assert.doesNotMatch(html, /Continue with Google|Get a code by text/, path);
    assert.ok(!html.includes(eventName), path);
  }
  const live = await get(`/invite/${segment(s.links.b)}`);
  assert.equal(live.status, 200);
  assert.match(await live.text(), /Continue with Google/);
});

test("a link that expires during sign-in fails at redemption", async () => {
  s.links.closing = await json(await createLink("party-closing", iso(Date.now() + day)), 201);
  const opened = await get(`/invite/${segment(s.links.closing)}`);
  assert.equal(opened.status, 200);
  assert.match(await opened.text(), /Continue with Google/);

  await expireInFirestore(s.links.closing);
  const guest = await signIn();
  const refused = await json(await redeem(s.links.closing, guest), 404);
  assert.equal(typeof refused.code, "string");
  assert.equal(await membership(guest), undefined);
});

test("the blocked account still can't redeem a newly created live link", async () => {
  s.links.latest = await json(await createLink("party-latest"), 201);
  assert.equal((await redeem(s.links.latest, s.blocked)).status, 404);
  const record = await membership(s.blocked);
  assert.equal(record.membershipStatus, "removed");
  assert.ok(record.blockedAt);
  const view = await reach(s.blocked);
  assert.deepEqual([view.pageStatus, view.apiStatus, view.profileStatus], [404, 404, 200]);
});

test("only the owner can permanently close the event and queue the active RSVP audience once", async () => {
  const path = `/api/host/events/${s.eventId}`;
  const eventRef = db.collection("events").doc(s.eventId);
  const rsvp = (account) => send("POST", `/api/events/${s.eventId}/rsvp`, account);

  assert.equal((await fetch(appOrigin + path, {
    method: "DELETE", headers: { origin: appOrigin },
  })).status, 401);
  assert.equal((await fetch(appOrigin + path, {
    method: "DELETE", headers: { origin: "https://another.example.test", cookie: s.host.cookie },
  })).status, 403);
  assert.equal((await send("DELETE", `${path}-missing`, s.host)).status, 404);
  // Both guests have grants. Neither can close the event.
  for (const guest of [s.lateGuest, s.member]) {
    assert.equal((await json(await send("DELETE", path, guest), 404)).code, "event_unavailable");
    assert.equal((await json(await send("DELETE", path, guest, { deletePlaylist: true }), 404)).code, "event_unavailable");
  }
  assert.equal((await eventRef.get()).get("closedAt"), undefined);

  await json(await send("PATCH", `${path}/listing`, s.host, { listed: true }), 200);
  await json(await send("PATCH", `${path}/capacity`, s.host, { capacity: 2 }), 200);
  s.waitlisted = await signInByPhone({ line: "0234" });
  const noEmail = await signInByPhone({ line: "0235" });
  const lateRsvp = await signIn();
  const noRsvp = await signIn();
  await json(await send("PATCH", "/api/account/contact-email", s.waitlisted,
    { contactEmail: "waitlisted@example.test" }), 200);
  for (const guest of [s.waitlisted, noEmail, lateRsvp, noRsvp]) {
    assert.equal((await redeem(s.links.b, guest)).status, 200);
  }
  for (const guest of [s.waitlisted, noEmail]) {
    assert.deepEqual(await json(await rsvp(guest), 200), { rsvpStatus: "waitlisted" });
  }

  const [first, second, attendance] = await Promise.all([
    send("DELETE", path, s.host), send("DELETE", path, s.host), rsvp(lateRsvp),
  ]);
  for (const response of [first, second, await send("DELETE", path, s.host)]) {
    assert.equal(response.status, 204, await response.text());
    assert.equal(response.headers.get("cache-control"), "no-store");
  }
  const event = await eventRef.get();
  assert.ok(event.get("closedAt") instanceof Timestamp);
  assert.equal(event.get("listed"), false);

  const expected = [s.member, s.lateGuest, s.waitlisted];
  if (attendance.status === 200) {
    assert.deepEqual(await json(attendance, 200), { rsvpStatus: "waitlisted" });
    expected.push(lateRsvp);
  } else {
    assert.equal((await json(attendance, 404)).code, "event_unavailable");
  }
  const notices = (await emailBatches(s.eventId).get()).docs.filter((batch) => batch.get("kind") === "event-closure");
  assert.equal(notices.length, 1);
  const notice = notices[0].data();
  assert.deepEqual(Object.keys(notice).sort(), ["createdAt", "eventId", "eventName", "kind", "recipients", "state"]);
  assert.equal(notice.eventName, eventName);
  assert.equal(notice.state, "pending");
  assert.ok(notice.createdAt.isEqual(event.get("closedAt")), "closure and notice share the commit timestamp");
  assert.deepEqual(notice.recipients.sort((a, b) => a.uid.localeCompare(b.uid)),
    expected.map((guest) => ({ uid: guest.uid, participantId: participantId(guest) })).sort((a, b) => a.uid.localeCompare(b.uid)));
});

test("a closed event is unavailable through listings, private links, and live invites", async () => {
  const newGuest = await signIn();
  for (const viewer of [s.host, s.lateGuest, newGuest]) {
    const view = await reach(viewer);
    assert.deepEqual([view.homeListed, view.profileListed], [false, false]);
    assert.deepEqual([view.pageStatus, view.apiStatus, view.bannerStatus, view.referenceStatus], [404, 404, 404, 404]);
    assertNothingProtected(view, "closed event");
  }

  const invitePage = await get(`/invite/${segment(s.links.b)}`);
  assert.equal(invitePage.status, 404);
  assert.doesNotMatch(await invitePage.text(), /Continue with Google|Get a code by text/);
  assert.equal((await json(await redeem(s.links.b, newGuest), 404)).code, "invite_unavailable");
  assert.equal(await membership(newGuest), undefined);

  const hostEvents = await get("/host/events", s.host);
  assert.equal(hostEvents.status, 200);
  assert.ok(!(await hostEvents.text()).includes(eventName));
  assert.equal((await json(await send("POST", "/api/host/events", s.host, s.creation), 409)).code, "request_conflict");
});

test("closure blocks attendance, delegated permissions, announcements, requests, and sharing", async () => {
  const event = `/api/events/${s.eventId}`;
  const hostEvent = `/api/host/events/${s.eventId}`;
  const before = await membership(s.lateGuest);
  const updates = [
    ["POST", `${event}/rsvp`, s.lateGuest],
    ["DELETE", `${event}/rsvp`, s.lateGuest],
    ["PATCH", `${hostEvent}/capacity`, s.host, { capacity: 5 }],
    ["PATCH", `${hostEvent}/details`, s.lateGuest, { location: "Replacement venue" }],
    ["PUT", `${hostEvent}/guests/${participantId(s.lateGuest)}/permissions`, s.host, { grants: [] }],
    ["POST", `${event}/announcements`, s.member, { text: "Closed event announcement" }],
    ["POST", `${event}/song-requests`, s.member, { trackId: "4uLU6hMCjMI75M1A2tKUQC", name: "Sam" }],
    ["PUT", `${hostEvent}/tracklist-sharing`, s.host, { mode: "confirmed" }],
  ];
  for (const [method, path, account, body] of updates) {
    assert.equal((await json(await send(method, path, account, body), 404)).code, "event_unavailable", path);
  }
  for (const path of [`${event}/announcements`, `${event}/tracklist`]) {
    assert.equal((await json(await get(path, s.member), 404)).code, "event_unavailable", path);
  }
  assert.deepEqual(await membership(s.lateGuest), before);
});

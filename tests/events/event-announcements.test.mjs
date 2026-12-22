import assert from "node:assert/strict";
import { createHash, randomUUID } from "node:crypto";
import process from "node:process";
import test from "node:test";
import { initializeApp } from "firebase-admin/app";
import { getFirestore, Timestamp } from "firebase-admin/firestore";
import { appOrigin, signIn } from "./emulator-session.mjs";

process.env.FIRESTORE_EMULATOR_HOST = "127.0.0.1:8080";
const db = getFirestore(initializeApp({ projectId: "demo-taal" }));

async function createEvent(t, ownerUid, fields = {}) {
  const event = db.collection("events").doc(`test-${randomUUID()}`);
  t.after(() => db.recursiveDelete(event));
  await event.create({ ownerUid, name: "Announcement test event", startAt: null, capacity: null, ...fields });
  return event;
}

async function addMember(event, account, fields = {}) {
  const key = createHash("sha256").update(account.uid).digest("hex");
  const ref = event.collection("participants").doc(key);
  await ref.create({
    uid: account.uid,
    membershipStatus: "active",
    blockedAt: null,
    rsvpStatus: "confirmed",
    waitlistPosition: null,
    joinedAt: Timestamp.now(),
    ...fields,
  });
  return ref;
}

async function requestBoard(eventId, account, expectedStatus, options = {}) {
  const response = await fetch(`${appOrigin}/api/events/${eventId}/announcements`, {
    method: options.method,
    headers: { ...(account && { cookie: account.cookie }), ...options.headers },
    body: options.body,
  });
  assert.equal(response.status, expectedStatus, await response.clone().text());
  assert.match(response.headers.get("cache-control"), /no-store/);
  return response.json();
}

function readBoard(eventId, account, expectedStatus) {
  return requestBoard(eventId, account, expectedStatus);
}

function publish(eventId, account, body, expectedStatus, headers) {
  return requestBoard(eventId, account, expectedStatus, {
    method: "POST",
    headers: { origin: appOrigin, "content-type": "application/json", ...headers },
    body: JSON.stringify(body),
  });
}

function open(path, account, headers = {}) {
  return fetch(appOrigin + path, { headers: { ...(account && { cookie: account.cookie }), ...headers } });
}

test("only the event owner can publish valid announcement text", async (t) => {
  const [owner, confirmed, waitlisted, stranger] = await Promise.all([signIn(), signIn(), signIn(), signIn()]);
  const event = await createEvent(t, owner.uid);
  await addMember(event, confirmed);
  await addMember(event, waitlisted, { rsvpStatus: "waitlisted", waitlistPosition: 1 });
  const body = { text: "Doors open at eight." };

  assert.equal((await publish(event.id, null, body, 401)).code, "sign_in_required");
  assert.equal((await publish(event.id, { cookie: "taal_session=invalid" }, body, 401)).code, "sign_in_required");
  assert.equal((await publish(event.id, owner, body, 403, { origin: "https://example.test" })).code, "invalid_origin");
  assert.equal((await publish(event.id, owner, body, 415, { "content-type": "text/plain" })).code, "invalid_content_type");
  const malformed = await requestBoard(event.id, owner, 400, {
    method: "POST",
    headers: { origin: appOrigin, "content-type": "application/json" },
    body: "{",
  });
  assert.equal(malformed.code, "invalid_input");
  for (const invalid of [null, [], { text: "" }, { text: " \n " }, { text: "x".repeat(2001) }, { text: 7 }, { ...body, authorUid: owner.uid }]) {
    assert.equal((await publish(event.id, owner, invalid, 400)).code, "invalid_input");
  }

  assert.equal((await publish(event.id, confirmed, body, 403)).code, "posting_not_allowed");
  assert.equal((await publish(event.id, waitlisted, body, 403)).code, "confirmed_rsvp_required");
  assert.equal((await publish(event.id, stranger, body, 404)).code, "event_unavailable");
  for (const unavailable of [`test-${randomUUID()}`, "invalid id"]) {
    assert.equal((await publish(encodeURIComponent(unavailable), owner, body, 404)).code, "event_unavailable");
  }
  assert.equal((await event.collection("announcements").get()).size, 0);

  const longest = await publish(event.id, owner, { text: `  ${"y".repeat(2000)}  ` }, 201);
  assert.equal(longest.text.length, 2000);
  const post = await publish(event.id, owner, { text: "  Line one\nLine two  " }, 201);
  assert.deepEqual(Object.keys(post).sort(), ["id", "publishedAt", "text"]);
  assert.equal(post.text, "Line one\nLine two");
  assert.equal(new Date(post.publishedAt).toISOString(), post.publishedAt);

  const stored = (await event.collection("announcements").doc(post.id).get()).data();
  assert.equal(stored.authorUid, owner.uid);
  assert.equal(stored.text, post.text);
});

test("owner posts persist, stay on their event, and list newest first with allowed fields", async (t) => {
  const [owner, otherOwner, guest] = await Promise.all([signIn(), signIn(), signIn()]);
  const event = await createEvent(t, owner.uid);
  const otherEvent = await createEvent(t, otherOwner.uid);
  const anotherOwnEvent = await createEvent(t, owner.uid);
  await addMember(event, guest);
  await addMember(otherEvent, guest);

  const first = await publish(event.id, owner, { text: "Earlier board post" }, 201);
  const latest = await publish(event.id, owner, { text: "Latest board post" }, 201);
  const other = await publish(otherEvent.id, otherOwner, { text: "Another event’s post" }, 201);
  assert.equal((await publish(otherEvent.id, owner, { text: "Wrong event" }, 404)).code, "event_unavailable");

  for (const viewer of [owner, guest]) {
    const board = await readBoard(event.id, viewer, 200);
    assert.deepEqual(Object.keys(board).sort(), ["announcements", "canPublish", "truncated"]);
    assert.equal(board.truncated, false);
    assert.deepEqual(board.announcements, [latest, first]);
    assert.equal(board.canPublish, viewer === owner);
  }
  assert.deepEqual(await readBoard(otherEvent.id, guest, 200), { announcements: [other], truncated: false, canPublish: false });
  assert.deepEqual(await readBoard(anotherOwnEvent.id, owner, 200), { announcements: [], truncated: false, canPublish: true });
  assert.equal((await readBoard(otherEvent.id, owner, 404)).code, "event_unavailable");

  for (const account of [null, { cookie: "taal_session=invalid" }]) {
    assert.equal((await readBoard(event.id, account, 401)).code, "sign_in_required");
  }
});

test("a waitlisted guest reads the earlier history only after promotion", async (t) => {
  const [owner, confirmed, waiting] = await Promise.all([signIn(), signIn(), signIn()]);
  const event = await createEvent(t, owner.uid, { capacity: 1 });
  await addMember(event, confirmed);
  const waitingRef = await addMember(event, waiting, { rsvpStatus: "waitlisted", waitlistPosition: 1 });
  const earlier = await publish(event.id, owner, { text: "Posted while the guest waited" }, 201);

  assert.equal((await readBoard(event.id, waiting, 403)).code, "confirmed_rsvp_required");
  const waitingPage = await open(`/events/${event.id}`, waiting);
  assert.equal(waitingPage.status, 200);
  const waitingHtml = await waitingPage.text();
  assert.doesNotMatch(waitingHtml, /Posted while the guest waited|event-announcements-heading/);

  // The confirmed guest cancels, which promotes the first waitlisted guest in the same transaction.
  const cancel = await fetch(`${appOrigin}/api/events/${event.id}/rsvp`, {
    method: "DELETE",
    headers: { origin: appOrigin, cookie: confirmed.cookie },
  });
  assert.equal(cancel.status, 204);
  assert.equal((await waitingRef.get()).get("rsvpStatus"), "confirmed");

  assert.deepEqual(await readBoard(event.id, waiting, 200), { announcements: [earlier], truncated: false, canPublish: false });
  assert.equal((await readBoard(event.id, confirmed, 404)).code, "event_unavailable");
});

test("direct reads fail after cancellation, removal, or a block", async (t) => {
  const owner = await signIn();
  const event = await createEvent(t, owner.uid);
  await publish(event.id, owner, { text: "Members-only update" }, 201);

  const changes = [
    { membershipStatus: "canceled", rsvpStatus: "none" },
    { membershipStatus: "removed" },
    { blockedAt: Timestamp.now() },
  ];
  for (const change of changes) {
    const guest = await signIn();
    const member = await addMember(event, guest);
    assert.equal((await readBoard(event.id, guest, 200)).announcements.length, 1);

    await member.update(change);
    assert.equal((await readBoard(event.id, guest, 404)).code, "event_unavailable");
    assert.equal((await publish(event.id, guest, { text: "Still here?" }, 404)).code, "event_unavailable");
    const page = await open(`/events/${event.id}`, guest);
    assert.doesNotMatch(await page.text(), /Members-only update/);
  }

  const noRsvp = await signIn();
  await addMember(event, noRsvp, { rsvpStatus: "none" });
  assert.equal((await readBoard(event.id, noRsvp, 403)).code, "confirmed_rsvp_required");
});

test("the event page shows the board to members only and no listing or preview includes it", async (t) => {
  const [owner, guest, visitor] = await Promise.all([signIn(), signIn(), signIn()]);
  const profileId = randomUUID();
  const host = db.collection("hostAccounts").doc(owner.uid);
  t.after(() => db.recursiveDelete(host));
  await host.create({ profileId, displayName: "Board Host" });
  const event = await createEvent(t, owner.uid, { listed: true });
  await addMember(event, guest);

  const path = `/events/${event.id}`;
  const empty = await (await open(path, owner)).text();
  assert.match(empty, /<label for="event-announcement-text">New announcement<\/label>/);
  assert.match(empty, /<textarea[^>]*required[^>]*maxLength="2000"/i);
  assert.match(empty, /No announcements yet/);

  const first = await publish(event.id, owner, { text: "Earlier private board news" }, 201);
  const latest = await publish(event.id, owner, { text: "Latest private board news\n<b>Plain text</b>" }, 201);
  for (const viewer of [owner, guest]) {
    const page = await open(path, viewer);
    assert.equal(page.status, 200);
    const html = await page.text();
    assert.ok(html.includes(`<time dateTime="${latest.publishedAt}"`) || html.includes(`<time datetime="${latest.publishedAt}"`));
    assert.match(html, /<p>Latest private board news\n&lt;b&gt;Plain text&lt;\/b&gt;<\/p>/);
    assert.ok(html.indexOf("Latest private board news") < html.indexOf(first.text));
    assert.doesNotMatch(html, /No announcements yet/);
    assert.equal(html.includes('id="event-announcement-text"'), viewer === owner);
  }

  const leaks = [
    [path, visitor, {}],
    [path, visitor, { RSC: "1" }],
    [path, null, {}],
    [`/api/events/${event.id}`, visitor, {}],
    [`/api/events/${event.id}`, guest, {}],
    ["/", visitor, {}],
    ["/", guest, {}],
    [`/hosts/${profileId}`, visitor, {}],
    [`/api/hosts/${profileId}/announcements`, guest, {}],
  ];
  for (const [leakPath, viewer, headers] of leaks) {
    const response = await open(leakPath, viewer, headers);
    assert.equal(response.status, 200, leakPath);
    assert.doesNotMatch(await response.text(), /private board news/, leakPath);
  }
  assert.equal((await readBoard(event.id, visitor, 404)).code, "event_unavailable");
});

test("a board read returns the newest 100 posts and flags older ones", async (t) => {
  const [owner, guest] = await Promise.all([signIn(), signIn()]);
  const event = await createEvent(t, owner.uid, { listed: true });
  await addMember(event, guest);
  const posts = event.collection("announcements");
  const base = Date.now() - 24 * 60 * 60 * 1_000;
  const batch = db.batch();
  for (let index = 0; index < 100; index += 1) {
    batch.create(posts.doc(`seeded-${String(index).padStart(3, "0")}`), {
      text: `Seeded post ${index}`,
      authorUid: owner.uid,
      publishedAt: Timestamp.fromMillis(base + index * 60_000),
    });
  }
  await batch.commit();

  const full = await readBoard(event.id, guest, 200);
  assert.equal(full.announcements.length, 100);
  assert.equal(full.truncated, false);
  const fullPage = await (await open(`/events/${event.id}`, guest)).text();
  assert.doesNotMatch(fullPage, /Showing the latest 100 announcements/);

  const latest = await publish(event.id, owner, { text: "Newest post over the cap" }, 201);
  for (const viewer of [owner, guest]) {
    const board = await readBoard(event.id, viewer, 200);
    assert.equal(board.truncated, true);
    assert.equal(board.announcements.length, 100);
    assert.deepEqual(board.announcements[0], latest);
    assert.equal(board.announcements.at(-1).text, "Seeded post 1");
    assert.ok(!board.announcements.some(({ text }) => text === "Seeded post 0"));
    const timestamps = board.announcements.map(({ publishedAt }) => publishedAt);
    assert.deepEqual(timestamps, timestamps.toSorted().reverse());
  }

  const page = await (await open(`/events/${event.id}`, guest)).text();
  assert.match(page, /Showing the latest 100 announcements/);
  assert.match(page, /Newest post over the cap/);
  assert.doesNotMatch(page, /Seeded post 0</);
});

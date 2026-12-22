import assert from "node:assert/strict";
import { createHash, randomBytes, randomUUID } from "node:crypto";
import process from "node:process";
import test from "node:test";
import { initializeApp } from "firebase-admin/app";
import { getFirestore, Timestamp } from "firebase-admin/firestore";
import { appOrigin, signIn } from "./emulator-session.mjs";

process.env.FIRESTORE_EMULATOR_HOST = "127.0.0.1:8080";
const db = getFirestore(initializeApp({ projectId: "demo-taal" }));

async function createEvent(t, ownerUid, fields = {}) {
  const event = db.collection("events").doc(`test-${randomUUID()}`);
  t.after(async () => {
    // Posts to confirmed guests record email batches outside the event.
    const batches = await db.collection("eventEmailBatches").where("eventId", "==", event.id).get();
    await Promise.all(batches.docs.map(({ ref }) => ref.delete()));
    await db.recursiveDelete(event);
  });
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

test("only the owner or a guest with the posting grant can publish valid announcement text", async (t) => {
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

test("oversized posts and bodies are rejected without storing anything", async (t) => {
  const owner = await signIn();
  const event = await createEvent(t, owner.uid);

  assert.equal((await publish(event.id, owner, { text: "z".repeat(1_000_000) }, 400)).code, "invalid_input");
  assert.equal((await publish(event.id, owner, { text: "ok", padding: "p".repeat(500_000) }, 400)).code, "invalid_input");
  assert.equal((await publish(event.id, owner, { text: { toString: "x" } }, 400)).code, "invalid_input");
  assert.equal((await publish(event.id, owner, { text: ["x"] }, 400)).code, "invalid_input");
  assert.equal((await publish(event.id, owner, "x", 400)).code, "invalid_input");
  assert.equal((await publish(event.id, owner, { text: "ok" }, 415, { "content-type": "application/x-www-form-urlencoded" })).code, "invalid_content_type");
  const noOrigin = await requestBoard(event.id, owner, 403, {
    method: "POST",
    headers: { "content-type": "application/json" },
    body: JSON.stringify({ text: "ok" }),
  });
  assert.equal(noOrigin.code, "invalid_origin");
  assert.equal((await event.collection("announcements").get()).size, 0);
});

test("posts never cross between two events of the same owner", async (t) => {
  const [owner, guestA, guestB] = await Promise.all([signIn(), signIn(), signIn()]);
  const eventA = await createEvent(t, owner.uid);
  const eventB = await createEvent(t, owner.uid);
  await addMember(eventA, guestA);
  await addMember(eventB, guestB);

  const postA = await publish(eventA.id, owner, { text: "Only for event A" }, 201);
  const postB = await publish(eventB.id, owner, { text: "Only for event B" }, 201);

  assert.deepEqual(await readBoard(eventA.id, owner, 200), { announcements: [postA], truncated: false, canPublish: true });
  assert.deepEqual(await readBoard(eventB.id, owner, 200), { announcements: [postB], truncated: false, canPublish: true });
  assert.deepEqual((await readBoard(eventA.id, guestA, 200)).announcements, [postA]);
  assert.deepEqual((await readBoard(eventB.id, guestB, 200)).announcements, [postB]);
  assert.equal((await readBoard(eventB.id, guestA, 404)).code, "event_unavailable");
  assert.equal((await readBoard(eventA.id, guestB, 404)).code, "event_unavailable");

  const pageA = await (await open(`/events/${eventA.id}`, guestA)).text();
  assert.match(pageA, /Only for event A/);
  assert.doesNotMatch(pageA, /Only for event B/);
  assert.ok(!pageA.includes(postB.id));
});

test("a waitlisted guest is promoted by a capacity increase and then reads earlier posts", async (t) => {
  const [owner, confirmed, waiting] = await Promise.all([signIn(), signIn(), signIn()]);
  const event = await createEvent(t, owner.uid, { capacity: 1 });
  await addMember(event, confirmed);
  const waitingRef = await addMember(event, waiting, { rsvpStatus: "waitlisted", waitlistPosition: 1 });
  const earlier = await publish(event.id, owner, { text: "Posted before the capacity change" }, 201);

  assert.equal((await readBoard(event.id, waiting, 403)).code, "confirmed_rsvp_required");
  assert.equal((await publish(event.id, waiting, { text: "Let me in" }, 403)).code, "confirmed_rsvp_required");

  const raise = await fetch(`${appOrigin}/api/host/events/${event.id}/capacity`, {
    method: "PATCH",
    headers: { origin: appOrigin, cookie: owner.cookie, "content-type": "application/json" },
    body: JSON.stringify({ capacity: 2 }),
  });
  assert.equal(raise.status, 200, await raise.clone().text());
  assert.equal((await waitingRef.get()).get("rsvpStatus"), "confirmed");

  assert.deepEqual(await readBoard(event.id, waiting, 200), { announcements: [earlier], truncated: false, canPublish: false });
  assert.equal((await publish(event.id, waiting, { text: "Now confirmed" }, 403)).code, "posting_not_allowed");
  const page = await (await open(`/events/${event.id}`, waiting)).text();
  assert.match(page, /Posted before the capacity change/);
});

test("canceled, removed, blocked, and never-joined guests see the same 404 as a missing event", async (t) => {
  const owner = await signIn();
  const event = await createEvent(t, owner.uid);
  const post = await publish(event.id, owner, { text: "Hidden members update" }, 201);
  const missingId = `test-${randomUUID()}`;

  const states = [
    ["canceled", { membershipStatus: "canceled", rsvpStatus: "none" }],
    ["removed", { membershipStatus: "removed" }],
    ["blocked", { blockedAt: Timestamp.now() }],
    ["never joined", null],
  ];
  for (const [label, fields] of states) {
    const guest = await signIn();
    if (fields) await addMember(event, guest, fields);

    const board = await readBoard(event.id, guest, 404);
    const missing = await readBoard(missingId, guest, 404);
    assert.deepEqual(board, missing, label);
    assert.deepEqual(
      await publish(event.id, guest, { text: "Try anyway" }, 404),
      await publish(missingId, guest, { text: "Try anyway" }, 404),
      label,
    );

    const page = await open(`/events/${event.id}`, guest);
    const missingPage = await open(`/events/${missingId}`, guest);
    assert.equal(page.status, 404, label);
    assert.equal(missingPage.status, 404, label);
    const html = await page.text();
    assert.doesNotMatch(html, /Hidden members update|event-announcements-heading/, label);
    assert.ok(!html.includes(post.id), label);
  }
  assert.equal((await event.collection("announcements").get()).size, 1);
});

test("a post racing an owner change is either stored by the old owner or refused", async (t) => {
  const [owner, nextOwner] = await Promise.all([signIn(), signIn()]);
  for (let round = 0; round < 5; round += 1) {
    const event = await createEvent(t, owner.uid);
    const [result] = await Promise.all([
      fetch(`${appOrigin}/api/events/${event.id}/announcements`, {
        method: "POST",
        headers: { origin: appOrigin, cookie: owner.cookie, "content-type": "application/json" },
        body: JSON.stringify({ text: `Race ${round}` }),
      }),
      event.update({ ownerUid: nextOwner.uid }),
    ]);
    const stored = await event.collection("announcements").get();
    if (result.status === 201) {
      const body = await result.json();
      assert.equal(stored.size, 1);
      assert.equal(stored.docs[0].id, body.id);
      assert.equal(stored.docs[0].get("authorUid"), owner.uid);
    } else {
      assert.equal(result.status, 404, await result.text());
      assert.equal(stored.size, 0);
    }
    assert.equal((await publish(event.id, owner, { text: "Old owner" }, 404)).code, "event_unavailable");
    assert.equal((await readBoard(event.id, owner, 404)).code, "event_unavailable");
    const board = await readBoard(event.id, nextOwner, 200);
    assert.equal(board.canPublish, true);
    assert.equal(board.announcements.length, stored.size);
  }
});

test("a board read racing a guest cancel never returns posts to a canceled guest afterwards", async (t) => {
  const owner = await signIn();
  const event = await createEvent(t, owner.uid);
  await publish(event.id, owner, { text: "Race board post" }, 201);
  for (let round = 0; round < 5; round += 1) {
    const guest = await signIn();
    const member = await addMember(event, guest);
    const [read, cancel] = await Promise.all([
      fetch(`${appOrigin}/api/events/${event.id}/announcements`, { headers: { cookie: guest.cookie } }),
      fetch(`${appOrigin}/api/events/${event.id}/rsvp`, { method: "DELETE", headers: { origin: appOrigin, cookie: guest.cookie } }),
    ]);
    assert.equal(cancel.status, 204);
    assert.ok([200, 404].includes(read.status), String(read.status));
    assert.equal((await member.get()).get("membershipStatus"), "canceled");
    assert.equal((await readBoard(event.id, guest, 404)).code, "event_unavailable");
    assert.equal((await publish(event.id, guest, { text: "After cancel" }, 404)).code, "event_unavailable");
  }
  assert.equal((await event.collection("announcements").get()).size, 1);
});

test("board text and post ids stay out of the preview, listings, event API, and host profile", async (t) => {
  const [owner, guest, visitor] = await Promise.all([signIn(), signIn(), signIn()]);
  const profileId = randomUUID();
  const host = db.collection("hostAccounts").doc(owner.uid);
  t.after(() => db.recursiveDelete(host));
  await host.create({ profileId, displayName: "Leak Check Host" });
  const event = await createEvent(t, owner.uid, { listed: true });
  await addMember(event, guest);

  const token = randomBytes(32).toString("base64url");
  const invite = db.collection("eventInvites").doc(token);
  t.after(() => invite.delete());
  await invite.create({
    eventId: event.id,
    slug: "leak-check",
    createdAt: Timestamp.now(),
    expiresAt: Timestamp.fromMillis(Date.now() + 3_600_000),
    expirationMode: "manual",
    disabledAt: null,
  });

  const post = await publish(event.id, owner, { text: "Secret board marker" }, 201);
  const paths = [
    [`/invite/leak-check-${token}`, visitor],
    [`/invite/leak-check-${token}`, null],
    ["/", visitor],
    ["/", null],
    [`/events/${event.id}`, visitor],
    [`/api/events/${event.id}`, owner],
    [`/api/events/${event.id}`, guest],
    [`/api/events/${event.id}`, visitor],
    [`/hosts/${profileId}`, visitor],
    [`/hosts/${profileId}`, guest],
    [`/api/hosts/${profileId}/announcements`, visitor],
    [`/api/hosts/${profileId}/announcements`, guest],
  ];
  for (const [path, viewer] of paths) {
    const response = await open(path, viewer);
    assert.equal(response.status, 200, path);
    const body = await response.text();
    assert.doesNotMatch(body, /Secret board marker/, path);
    assert.ok(!body.includes(post.id), path);
  }
});

test("each post exposes only id, text, and publishedAt", async (t) => {
  const [owner, guest] = await Promise.all([signIn(), signIn()]);
  const event = await createEvent(t, owner.uid);
  await addMember(event, guest);
  const created = await publish(event.id, owner, { text: "Shape check" }, 201);
  assert.deepEqual(Object.keys(created).sort(), ["id", "publishedAt", "text"]);

  for (const viewer of [owner, guest]) {
    const response = await fetch(`${appOrigin}/api/events/${event.id}/announcements`, { headers: { cookie: viewer.cookie } });
    const raw = await response.text();
    assert.ok(!raw.includes(owner.uid), "author uid leaked");
    assert.doesNotMatch(raw, /authorUid/);
    const [item] = JSON.parse(raw).announcements;
    assert.deepEqual(Object.keys(item).sort(), ["id", "publishedAt", "text"]);
    assert.deepEqual(item, created);
  }
  for (const viewer of [owner, guest]) {
    const html = await (await open(`/events/${event.id}`, viewer)).text();
    assert.doesNotMatch(html, /authorUid/);
  }
  const guestPage = await (await open(`/events/${event.id}`, guest)).text();
  assert.ok(!guestPage.includes(owner.uid), "owner uid on guest page");
});

test("HTML and script in a post render as escaped text", async (t) => {
  const [owner, guest] = await Promise.all([signIn(), signIn()]);
  const event = await createEvent(t, owner.uid);
  await addMember(event, guest);
  const text = `<script>window.__boardInjected = 1</script><img src=x onerror="alert(1)"><a href="javascript:alert(1)">tap</a>`;
  const post = await publish(event.id, owner, { text }, 201);
  assert.equal(post.text, text);
  assert.equal((await readBoard(event.id, guest, 200)).announcements[0].text, text);

  for (const viewer of [owner, guest]) {
    const html = await (await open(`/events/${event.id}`, viewer)).text();
    assert.ok(!html.includes("<script>window.__boardInjected"), "raw script tag rendered");
    assert.ok(!html.includes('<img src=x onerror'), "raw img tag rendered");
    assert.ok(!html.includes('<a href="javascript:alert(1)"'), "raw link rendered");
    assert.ok(html.includes("&lt;script&gt;window.__boardInjected = 1&lt;/script&gt;&lt;img src=x onerror="), "escaped text missing");
  }
});

test("the truncation flag flips exactly between 100 and 101 posts", async (t) => {
  const [owner, guest] = await Promise.all([signIn(), signIn()]);
  const event = await createEvent(t, owner.uid);
  await addMember(event, guest);
  const posts = event.collection("announcements");
  const base = Date.now() - 2 * 24 * 60 * 60 * 1_000;
  const seed = async (from, to) => {
    const batch = db.batch();
    for (let index = from; index < to; index += 1) {
      batch.create(posts.doc(`edge-${String(index).padStart(3, "0")}`), {
        text: `Edge post ${index}`,
        authorUid: owner.uid,
        publishedAt: Timestamp.fromMillis(base + index * 60_000),
      });
    }
    await batch.commit();
  };

  await seed(0, 99);
  let board = await readBoard(event.id, guest, 200);
  assert.equal(board.announcements.length, 99);
  assert.equal(board.truncated, false);

  await seed(99, 100);
  board = await readBoard(event.id, guest, 200);
  assert.equal(board.announcements.length, 100);
  assert.equal(board.truncated, false);
  assert.equal(board.announcements[0].text, "Edge post 99");
  assert.equal(board.announcements.at(-1).text, "Edge post 0");
  assert.doesNotMatch(await (await open(`/events/${event.id}`, guest)).text(), /Showing the latest 100 announcements/);

  await seed(100, 101);
  board = await readBoard(event.id, guest, 200);
  assert.equal(board.announcements.length, 100);
  assert.equal(board.truncated, true);
  assert.equal(board.announcements[0].text, "Edge post 100");
  assert.equal(board.announcements.at(-1).text, "Edge post 1");
  assert.ok(!board.announcements.some(({ id }) => id === "edge-000"));
  assert.match(await (await open(`/events/${event.id}`, guest)).text(), /Showing the latest 100 announcements/);
});

test("each publication saves an audit entry that outlives the author's access", async (t) => {
  const [owner, guest, nextOwner] = await Promise.all([signIn(), signIn(), signIn()]);
  const event = await createEvent(t, owner.uid);
  await addMember(event, guest);
  const audits = async () => (await event.collection("auditEntries").get()).docs.map((doc) => doc.data());

  // Refused posts leave no audit entry.
  await publish(event.id, guest, { text: "Guest post" }, 403);
  await publish(event.id, owner, { text: "   " }, 400);
  assert.deepEqual(await audits(), []);

  const first = await publish(event.id, owner, { text: "Doors at 8" }, 201);
  const second = await publish(event.id, owner, { text: "Bring a jacket" }, 201);
  const entries = await audits();
  assert.equal(entries.length, 2);
  assert.deepEqual(entries.map((entry) => entry.announcementId).sort(), [first.id, second.id].sort());
  for (const entry of entries) {
    assert.deepEqual(Object.keys(entry).sort(), ["action", "actorUid", "announcementId", "createdAt"]);
    assert.equal(entry.action, "event_announcement_published");
    assert.equal(entry.actorUid, owner.uid);
    assert.ok(entry.createdAt instanceof Timestamp);
    assert.ok(!JSON.stringify(entry).includes("Doors at 8"), "the entry does not copy the post text");
  }

  // The author loses access; the audit history stays.
  await event.update({ ownerUid: nextOwner.uid });
  assert.equal((await readBoard(event.id, owner, 404)).code, "event_unavailable");
  assert.equal((await audits()).length, 2);
});

const poster = { grants: ["postAnnouncements"] };
const posts = async (event) => (await event.collection("announcements").get()).docs.map((doc) => doc.data());
const participantId = (account) => createHash("sha256").update(account.uid).digest("hex");

test("a confirmed guest with the posting grant publishes as themselves with the owner's validation", async (t) => {
  const [owner, guest, reader] = await Promise.all([signIn(), signIn(), signIn()]);
  const event = await createEvent(t, owner.uid);
  await addMember(event, guest, poster);
  await addMember(event, reader);

  assert.equal((await readBoard(event.id, guest, 200)).canPublish, true);
  assert.equal((await readBoard(event.id, reader, 200)).canPublish, false);
  for (const invalid of [{ text: "" }, { text: " \n " }, { text: "x".repeat(2001) }, { text: "Hi", authorUid: owner.uid }]) {
    assert.equal((await publish(event.id, guest, invalid, 400)).code, "invalid_input");
  }

  const post = await publish(event.id, guest, { text: "  Bring a jacket  " }, 201);
  assert.deepEqual(Object.keys(post).sort(), ["id", "publishedAt", "text"]);
  assert.equal(post.text, "Bring a jacket");
  const stored = (await event.collection("announcements").doc(post.id).get()).data();
  assert.equal(stored.authorUid, guest.uid);
  const [entry] = (await event.collection("auditEntries").get()).docs.map((doc) => doc.data());
  assert.equal(entry.actorUid, guest.uid);
  assert.equal(entry.announcementId, post.id);

  // Readers get the post with the same fields as an owner post and no account IDs.
  const board = await readBoard(event.id, reader, 200);
  assert.deepEqual(board.announcements, [post]);
  assert.ok(!JSON.stringify(board).includes(guest.uid));
});

test("the editing grant, a grant at another event, or a stale grant can't publish", async (t) => {
  const [owner, editor, elsewhere, waitlisted, canceled, removed] = await Promise.all(Array.from({ length: 6 }, () => signIn()));
  const event = await createEvent(t, owner.uid);
  const other = await createEvent(t, owner.uid);
  await addMember(event, editor, { grants: ["editDetails"] });
  await addMember(event, elsewhere);
  await addMember(other, elsewhere, poster);
  await addMember(event, waitlisted, { ...poster, rsvpStatus: "waitlisted", waitlistPosition: 1 });
  await addMember(event, canceled, { ...poster, membershipStatus: "canceled", rsvpStatus: "none" });
  await addMember(event, removed, { ...poster, membershipStatus: "removed", rsvpStatus: "none", blockedAt: Timestamp.now() });
  const body = { text: "Not allowed" };

  for (const account of [editor, elsewhere]) {
    assert.equal((await readBoard(event.id, account, 200)).canPublish, false);
    assert.equal((await publish(event.id, account, body, 403)).code, "posting_not_allowed");
  }
  assert.equal((await publish(event.id, waitlisted, body, 403)).code, "confirmed_rsvp_required");
  for (const account of [canceled, removed]) {
    assert.equal((await publish(event.id, account, body, 404)).code, "event_unavailable");
  }
  assert.deepEqual(await posts(event), []);
  assert.deepEqual((await event.collection("auditEntries").get()).size, 0);
  // The grant still works at its own event.
  await publish(other.id, elsewhere, { text: "Allowed here" }, 201);
});

test("the event page shows the posting form only to accounts that can post", async (t) => {
  const [owner, guest, reader] = await Promise.all([signIn(), signIn(), signIn()]);
  const event = await createEvent(t, owner.uid);
  await addMember(event, guest, poster);
  await addMember(event, reader, { grants: ["editDetails"] });
  const html = async (account) => (await open(`/events/${event.id}`, account)).text();

  for (const account of [owner, guest]) assert.match(await html(account), /id="event-announcement-text"/);
  assert.doesNotMatch(await html(reader), /id="event-announcement-text"/);
  await event.collection("participants").doc(participantId(guest)).update({ grants: [] });
  const revoked = await html(guest);
  assert.match(revoked, /id="event-announcements-heading"/);
  assert.doesNotMatch(revoked, /id="event-announcement-text"/);
});

/** Owner actions that end a guest's ability to post, sent through the app as the owner or guest would. */
const endPosting = {
  revoke: async (event, owner, guest) => {
    const response = await fetch(`${appOrigin}/api/host/events/${event.id}/guests/${participantId(guest)}/permissions`, {
      method: "PUT",
      headers: { origin: appOrigin, cookie: owner.cookie, "content-type": "application/json" },
      body: JSON.stringify({ grants: [] }),
    });
    assert.equal(response.status, 200, await response.text());
  },
  cancel: async (event, _owner, guest) => {
    const response = await fetch(`${appOrigin}/api/events/${event.id}/rsvp`, {
      method: "DELETE", headers: { origin: appOrigin, cookie: guest.cookie },
    });
    assert.equal(response.status, 204, await response.text());
  },
  remove: async (event, owner, guest) => {
    const response = await fetch(`${appOrigin}/api/host/events/${event.id}/guests/${participantId(guest)}`, {
      method: "DELETE", headers: { origin: appOrigin, cookie: owner.cookie },
    });
    assert.equal(response.status, 200, await response.text());
  },
};
// After a revoke the guest can still read the board; after a cancel or removal they can't.
const refusal = { revoke: [403, "posting_not_allowed"], cancel: [404, "event_unavailable"], remove: [404, "event_unavailable"] };

for (const change of Object.keys(endPosting)) {
  test(`a ${change} before a publish refuses it, even from a page opened earlier`, async (t) => {
    const [owner, guest] = await Promise.all([signIn(), signIn()]);
    const event = await createEvent(t, owner.uid);
    await addMember(event, guest, poster);
    assert.match(await (await open(`/events/${event.id}`, guest)).text(), /id="event-announcement-text"/);

    await endPosting[change](event, owner, guest);
    const [status, code] = refusal[change];
    assert.equal((await publish(event.id, guest, { text: "From an old page" }, status)).code, code);
    assert.deepEqual(await posts(event), []);
    if (change === "revoke") {
      const board = await readBoard(event.id, guest, 200);
      assert.equal(board.canPublish, false);
    } else {
      assert.equal((await readBoard(event.id, guest, 404)).code, "event_unavailable");
    }
  });

  test(`a publish before a ${change} stays on the board after the guest loses access`, async (t) => {
    const [owner, guest, reader] = await Promise.all([signIn(), signIn(), signIn()]);
    const event = await createEvent(t, owner.uid);
    await addMember(event, guest, poster);
    await addMember(event, reader);

    const post = await publish(event.id, guest, { text: "Posted in time" }, 201);
    await endPosting[change](event, owner, guest);
    assert.deepEqual((await readBoard(event.id, reader, 200)).announcements, [post]);
    assert.equal((await event.collection("announcements").doc(post.id).get()).get("authorUid"), guest.uid);
    assert.equal((await event.collection("auditEntries").where("announcementId", "==", post.id).get()).size, 1);
  });

  test(`a publish racing a ${change} is either stored before it or refused`, async (t) => {
    const [owner, guest] = await Promise.all([signIn(), signIn()]);
    const event = await createEvent(t, owner.uid);
    const guestRef = await addMember(event, guest, poster);

    const [response] = await Promise.all([
      fetch(`${appOrigin}/api/events/${event.id}/announcements`, {
        method: "POST",
        headers: { origin: appOrigin, cookie: guest.cookie, "content-type": "application/json" },
        body: JSON.stringify({ text: "Racing" }),
      }),
      endPosting[change](event, owner, guest),
    ]);
    const stored = await posts(event);
    if (response.status === 201) {
      assert.equal(stored.length, 1);
      assert.equal(stored[0].authorUid, guest.uid);
    } else {
      const [status, code] = refusal[change];
      assert.equal(response.status, status);
      assert.equal((await response.json()).code, code);
      assert.equal(stored.length, 0);
    }
    // Either way the change itself committed.
    const after = (await guestRef.get()).data();
    if (change === "revoke") assert.deepEqual(after.grants, []);
    else assert.notEqual(after.rsvpStatus, "confirmed");
  });
}

function guestCall(path, account, { method = "POST", body } = {}) {
  return fetch(appOrigin + path, {
    method,
    headers: { origin: appOrigin, cookie: account.cookie, ...(body !== undefined && { "content-type": "application/json" }) },
    body: body === undefined ? undefined : JSON.stringify(body),
  });
}

const savePermissions = (event, owner, guest, grants) =>
  guestCall(`/api/host/events/${event.id}/guests/${participantId(guest)}/permissions`, owner, { method: "PUT", body: { grants } });

async function inviteSegment(t, event) {
  const token = randomBytes(32).toString("base64url");
  const invite = db.collection("eventInvites").doc(token);
  t.after(() => invite.delete());
  await invite.create({
    eventId: event.id, slug: "board-rejoin", createdAt: Timestamp.now(),
    expiresAt: Timestamp.fromMillis(Date.now() + 3_600_000), expirationMode: "manual", disabledAt: null,
  });
  return `board-rejoin-${token}`;
}

const deliveryCounts = async () => Object.fromEntries(await Promise.all(["eventEmailBatches", "emailDeliveries", "smsDeliveries"]
  .map(async (name) => [name, (await db.collection(name).count().get()).data().count])));

test("the owner grants posting through the API, the guest posts, and a revoke stops the next post", async (t) => {
  const [owner, guest, reader] = await Promise.all([signIn(), signIn(), signIn()]);
  const event = await createEvent(t, owner.uid);
  await addMember(event, guest);
  await addMember(event, reader);
  const page = async () => (await open(`/events/${event.id}`, guest)).text();

  assert.equal((await publish(event.id, guest, { text: "Before the grant" }, 403)).code, "posting_not_allowed");
  assert.doesNotMatch(await page(), /id="event-announcement-text"/);

  const granted = await savePermissions(event, owner, guest, ["postAnnouncements"]);
  assert.equal(granted.status, 200, await granted.clone().text());
  assert.equal((await readBoard(event.id, guest, 200)).canPublish, true);
  assert.match(await page(), /id="event-announcement-text"/);
  const post = await publish(event.id, guest, { text: "Guest update" }, 201);

  const revoked = await savePermissions(event, owner, guest, []);
  assert.equal(revoked.status, 200);
  const refused = await publish(event.id, guest, { text: "After the revoke" }, 403);
  assert.equal(refused.code, "posting_not_allowed");
  assert.equal(refused.message, "You don’t have permission to publish announcements for this event.");
  assert.deepEqual(await readBoard(event.id, guest, 200), { announcements: [post], truncated: false, canPublish: false });
  assert.deepEqual((await readBoard(event.id, reader, 200)).announcements, [post]);
  assert.doesNotMatch(await page(), /id="event-announcement-text"/);
  const actions = (await event.collection("auditEntries").get()).docs.map((doc) => doc.get("action")).sort();
  assert.deepEqual(actions.filter((action) => action === "event_announcement_published"), ["event_announcement_published"]);
});

test("a blocked guest and a guest who left and rejoined with an old grant can't post", async (t) => {
  const [owner, blocked, rejoiner, confirmedAgain] = await Promise.all([signIn(), signIn(), signIn(), signIn()]);
  const event = await createEvent(t, owner.uid);
  // An active record with a block still in place, holding the grant.
  await addMember(event, blocked, { ...poster, blockedAt: Timestamp.now() });
  assert.equal((await publish(event.id, blocked, { text: "Blocked" }, 404)).code, "event_unavailable");

  // Records that ended before grants were cleared on leaving still hold the grant.
  await addMember(event, rejoiner, { ...poster, membershipStatus: "canceled", rsvpStatus: "none" });
  await addMember(event, confirmedAgain, { ...poster, membershipStatus: "canceled", rsvpStatus: "none" });
  const segment = await inviteSegment(t, event);
  assert.equal((await guestCall("/api/invites/redeem", rejoiner, { body: { invite: segment } })).status, 200);
  assert.equal((await guestCall(`/api/events/${event.id}/rsvp`, rejoiner)).status, 200);
  const confirm = await guestCall(`/api/host/events/${event.id}/guests`, owner, { body: { signIn: confirmedAgain.email } });
  assert.equal(confirm.status, 200, await confirm.clone().text());

  for (const account of [rejoiner, confirmedAgain]) {
    assert.equal((await readBoard(event.id, account, 200)).canPublish, false);
    assert.equal((await publish(event.id, account, { text: "Old grant" }, 403)).code, "posting_not_allowed");
  }
  assert.deepEqual(await posts(event), []);
});

test("a grant saved while the guest posts either lets that post in or refuses it cleanly", async (t) => {
  const owner = await signIn();
  for (let round = 0; round < 4; round += 1) {
    const guest = await signIn();
    const event = await createEvent(t, owner.uid);
    await addMember(event, guest);
    const post = () => guestCall(`/api/events/${event.id}/announcements`, guest, { body: { text: `Round ${round}` } });
    const grant = () => savePermissions(event, owner, guest, ["postAnnouncements"]);
    const [first, second] = await Promise.all(round % 2 ? [grant(), post()] : [post(), grant()]);
    const [granted, posted] = round % 2 ? [first, second] : [second, first];
    assert.equal(granted.status, 200);
    const stored = await posts(event);
    if (posted.status === 201) {
      assert.equal(stored.length, 1);
      assert.equal(stored[0].authorUid, guest.uid);
    } else {
      assert.equal(posted.status, 403);
      assert.equal((await posted.json()).code, "posting_not_allowed");
      assert.equal(stored.length, 0);
    }
    // The grant committed, so the next post goes through.
    await publish(event.id, guest, { text: "Next" }, 201);
  }
});

test("two permitted guests and the owner posting at once all publish, each as themselves", async (t) => {
  const [owner, first, second] = await Promise.all([signIn(), signIn(), signIn()]);
  const event = await createEvent(t, owner.uid);
  await addMember(event, first, poster);
  await addMember(event, second, poster);
  const before = await deliveryCounts();

  const responses = await Promise.all([owner, first, second, first, owner].map((account, index) =>
    guestCall(`/api/events/${event.id}/announcements`, account, { body: { text: `Post ${index}` } })));
  for (const response of responses) assert.equal(response.status, 201, await response.clone().text());
  const stored = await posts(event);
  assert.equal(stored.length, 5);
  assert.deepEqual(stored.map(({ authorUid }) => authorUid).sort(),
    [owner.uid, owner.uid, first.uid, first.uid, second.uid].sort());
  const entries = (await event.collection("auditEntries").get()).docs.map((doc) => doc.data());
  assert.equal(entries.length, 5);
  assert.deepEqual(entries.map(({ actorUid }) => actorUid).sort(), stored.map(({ authorUid }) => authorUid).sort());
  assert.equal((await readBoard(event.id, first, 200)).announcements.length, 5);
  // Each post records one email batch for the confirmed guests, both with an address, and sends nothing itself.
  const after = await deliveryCounts();
  assert.deepEqual(after, { ...before, eventEmailBatches: before.eventEmailBatches + 5 });
  const queued = (await db.collection("eventEmailBatches").where("eventId", "==", event.id).get()).docs;
  assert.equal(queued.length, 5);
  for (const batch of queued) {
    assert.equal(batch.get("kind"), "announcement");
    assert.deepEqual(batch.get("recipients").map(({ participantId: id }) => id).sort(),
      [participantId(first), participantId(second)].sort());
  }
});

test("guest posts expose no account IDs, emails, or authors on the board or page", async (t) => {
  const [owner, guest, reader] = await Promise.all([signIn(), signIn(), signIn()]);
  const event = await createEvent(t, owner.uid);
  await addMember(event, guest, poster);
  await addMember(event, reader);
  await publish(event.id, guest, { text: "Guest-written news" }, 201);
  await publish(event.id, owner, { text: "Owner-written news" }, 201);

  const secrets = [guest.uid, owner.uid, guest.email, owner.email, participantId(guest), "authorUid", "actorUid"];
  for (const viewer of [reader, guest, owner]) {
    const api = await (await fetch(`${appOrigin}/api/events/${event.id}/announcements`, { headers: { cookie: viewer.cookie } })).text();
    const page = await (await open(`/events/${event.id}`, viewer)).text();
    assert.match(page, /Guest-written news/);
    for (const secret of secrets) {
      assert.ok(!api.includes(secret), `board API includes ${secret}`);
      // The signed-in viewer's own email can appear in the page chrome; nobody else's details may.
      if (secret === viewer.email) continue;
      assert.ok(!page.includes(secret), `page includes ${secret}`);
    }
  }
});

test("the posting grant gives no access to host profile announcements", async (t) => {
  const [owner, guest] = await Promise.all([signIn(), signIn()]);
  const profileId = randomUUID();
  const host = db.collection("hostAccounts").doc(owner.uid);
  t.after(() => db.recursiveDelete(host));
  await host.create({ profileId, displayName: "Board Host" });
  const event = await createEvent(t, owner.uid, { listed: true });
  await addMember(event, guest, poster);

  const response = await guestCall(`/api/hosts/${profileId}/announcements`, guest, { body: { text: "Guest on the profile" } });
  assert.equal(response.status, 404, await response.clone().text());
  assert.equal((await response.json()).code, "profile_unavailable");
  assert.equal((await host.collection("profileAnnouncements").get()).size, 0);
  // The event post stays on the event board only.
  await publish(event.id, guest, { text: "Event-only guest post" }, 201);
  const profile = await (await fetch(`${appOrigin}/api/hosts/${profileId}/announcements`, { headers: { cookie: guest.cookie } })).text();
  assert.doesNotMatch(profile, /Event-only guest post/);
});

import assert from "node:assert/strict";
import { randomUUID } from "node:crypto";
import process from "node:process";
import test from "node:test";
import { initializeApp } from "firebase-admin/app";
import { getFirestore } from "firebase-admin/firestore";
import { appOrigin, signIn } from "./emulator-session.mjs";

process.env.FIRESTORE_EMULATOR_HOST = "127.0.0.1:8080";
const db = getFirestore(initializeApp({ projectId: "demo-taal" }));

async function createApprovedHost(t, profileId = randomUUID()) {
  const account = await signIn();
  const host = db.collection("hostAccounts").doc(account.uid);
  t.after(() => db.recursiveDelete(host));
  await host.create({ profileId, displayName: "Test Host" });
  return { ...account, host, profileId };
}

async function requestAnnouncements(profileId, account, expectedStatus, options = {}) {
  const response = await fetch(`${appOrigin}/api/hosts/${profileId}/announcements`, {
    method: options.method,
    headers: {
      ...(account && { cookie: account.cookie }),
      ...options.headers,
    },
    body: options.body,
  });
  assert.equal(response.status, expectedStatus, await response.clone().text());
  assert.match(response.headers.get("cache-control"), /no-store/);
  return response.json();
}

function publish(profileId, account, body, expectedStatus, headers) {
  return requestAnnouncements(profileId, account, expectedStatus, {
    method: "POST",
    headers: { origin: appOrigin, "content-type": "application/json", ...headers },
    body: JSON.stringify(body),
  });
}

test("only the approved profile owner can publish valid announcement text", async (t) => {
  const owner = await createApprovedHost(t);
  const otherHost = await createApprovedHost(t);
  const guest = await signIn();
  const { profileId } = owner;
  const body = { text: "First announcement" };

  assert.equal((await publish(profileId, null, body, 401)).code, "sign_in_required");
  assert.equal((await publish(profileId, guest, body, 404)).code, "profile_unavailable");
  assert.equal((await publish(profileId, otherHost, body, 404)).code, "profile_unavailable");
  assert.equal((await publish(profileId, owner, body, 403, { origin: "https://example.test" })).code, "invalid_origin");
  assert.equal((await publish(profileId, owner, body, 415, { "content-type": "text/plain" })).code, "invalid_content_type");

  const malformed = await requestAnnouncements(profileId, owner, 400, {
    method: "POST",
    headers: { origin: appOrigin, "content-type": "application/json" },
    body: "{",
  });
  assert.equal(malformed.code, "invalid_input");

  for (const invalid of [null, { text: " \n " }, { text: "x".repeat(2001) }, { text: 42 }, { ...body, profileId }]) {
    assert.equal((await publish(profileId, owner, invalid, 400)).code, "invalid_input");
  }
  assert.deepEqual(await requestAnnouncements(profileId, guest, 200), { announcements: [] });
  assert.deepEqual(await requestAnnouncements(otherHost.profileId, guest, 200), { announcements: [] });

  const post = await publish(profileId, owner, { text: "  Line one\nLine two  " }, 201);
  assert.deepEqual(Object.keys(post).sort(), ["id", "publishedAt", "text"]);
  assert.equal(post.text, "Line one\nLine two");
  assert.ok(post.id);
  assert.equal(new Date(post.publishedAt).toISOString(), post.publishedAt);
  assert.deepEqual(await requestAnnouncements(profileId, guest, 200), { announcements: [post] });

  await owner.host.delete();
  assert.equal((await publish(profileId, owner, body, 404)).code, "profile_unavailable");
  assert.equal((await requestAnnouncements(profileId, guest, 404)).code, "profile_unavailable");
});

test("direct reads enforce profile visibility and isolate each host’s persisted posts", async (t) => {
  const owner = await createApprovedHost(t);
  const otherHost = await createApprovedHost(t);
  const guest = await signIn();
  const first = await publish(owner.profileId, owner, { text: "Earlier announcement" }, 201);
  const laterPosts = await Promise.all([
    publish(owner.profileId, owner, { text: "Latest announcement A" }, 201),
    publish(owner.profileId, owner, { text: "Latest announcement B" }, 201),
  ]);
  const other = await publish(otherHost.profileId, otherHost, { text: "Another host’s announcement" }, 201);

  const { announcements } = await requestAnnouncements(owner.profileId, guest, 200);
  assert.deepEqual(new Set(announcements), new Set([first, ...laterPosts]));
  const timestamps = announcements.map(({ publishedAt }) => publishedAt);
  assert.deepEqual(timestamps, timestamps.toSorted().reverse());
  assert.equal(new Set(announcements.map(({ id }) => id)).size, 3);
  assert.deepEqual(await requestAnnouncements(otherHost.profileId, guest, 200), { announcements: [other] });

  for (const account of [null, { cookie: "taal_session=invalid" }]) {
    assert.equal((await requestAnnouncements(owner.profileId, account, 401)).code, "sign_in_required");
  }
  for (const unavailableProfile of [randomUUID(), "invalid-id"]) {
    assert.equal((await requestAnnouncements(unavailableProfile, guest, 404)).code, "profile_unavailable");
  }

  await createApprovedHost(t, owner.profileId);
  assert.equal((await requestAnnouncements(owner.profileId, guest, 404)).code, "profile_unavailable");
  assert.equal((await publish(owner.profileId, owner, { text: "Ambiguous profile" }, 404)).code, "profile_unavailable");
});

test("the profile shows published posts to verified viewers and offers the form only to its owner", async (t) => {
  const owner = await createApprovedHost(t);
  const [guest, otherHost] = await Promise.all([signIn(), createApprovedHost(t)]);
  const event = db.collection("events").doc(`test-${randomUUID()}`);
  t.after(() => event.delete());
  await event.create({ ownerUid: owner.uid, listed: true, name: "Profile announcement test event", startAt: null });

  function open(path, account, headers = {}) {
    return fetch(appOrigin + path, { headers: { ...(account && { cookie: account.cookie }), ...headers } });
  }

  const path = `/hosts/${owner.profileId}`;
  const startingPage = await open(path, owner);
  assert.equal(startingPage.status, 200);
  const startingHtml = await startingPage.text();
  assert.match(startingHtml, /<label for="profile-announcement-text">New announcement<\/label>/);
  assert.match(startingHtml, /<textarea[^>]*required[^>]*maxLength="2000"/i);
  assert.match(startingHtml, /Publish announcement/);
  assert.match(startingHtml, /No announcements yet/);

  const first = await publish(owner.profileId, owner, { text: "Earlier profile-only news" }, 201);
  const latest = await publish(owner.profileId, owner, { text: "Latest profile-only news\n<b>Plain text</b>" }, 201);
  for (const viewer of [owner, guest, otherHost]) {
    const profile = await open(path, viewer);
    assert.equal(profile.status, 200);
    assert.match(profile.headers.get("cache-control"), /no-store/);
    const html = await profile.text();
    assert.ok(html.includes(`<time dateTime="${latest.publishedAt}"`) || html.includes(`<time datetime="${latest.publishedAt}"`));
    assert.match(html, /<p>Latest profile-only news\n&lt;b&gt;Plain text&lt;\/b&gt;<\/p>/);
    assert.ok(html.indexOf(latest.text.split("\n")[0]) < html.indexOf(first.text));
    assert.doesNotMatch(html, /No announcements yet/);
    assert.equal(html.includes('id="profile-announcement-text"'), viewer === owner);
  }

  const navigation = await open(path, guest, { RSC: "1" });
  assert.equal(navigation.status, 200);
  assert.match(await navigation.text(), /Latest profile-only news/);
  for (const headers of [{}, { RSC: "1" }]) {
    const signedOut = await open(path, null, headers);
    assert.equal(signedOut.status, 200);
    assert.doesNotMatch(await signedOut.text(), /profile-only news|Publish announcement/);
  }

  for (const eventPath of [`/events/${event.id}`, `/api/events/${event.id}`]) {
    const page = await open(eventPath, owner);
    assert.equal(page.status, 200);
    assert.doesNotMatch(await page.text(), /profile-only news/);
  }
});

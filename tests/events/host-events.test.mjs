import assert from "node:assert/strict";
import { execFile } from "node:child_process";
import { randomUUID } from "node:crypto";
import process from "node:process";
import test from "node:test";
import { promisify } from "node:util";
import { initializeApp } from "firebase-admin/app";
import { getFirestore } from "firebase-admin/firestore";
import { appOrigin, signIn } from "./emulator-session.mjs";

process.env.FIRESTORE_EMULATOR_HOST = "127.0.0.1:8080";
const db = getFirestore(initializeApp({ projectId: "demo-taal" }));
const exec = promisify(execFile);

function request(path, account, options = {}) {
  return fetch(appOrigin + path, {
    redirect: "manual",
    ...options,
    headers: { ...(account && { cookie: account.cookie }), ...options.headers },
  });
}

function post(path, account, body, headers = {}) {
  return request(path, account, {
    method: "POST",
    headers: { origin: appOrigin, "content-type": "application/json", ...headers },
    body: JSON.stringify(body),
  });
}

function createEvent(account, body, headers) {
  return post("/api/host/events", account, body, headers);
}

function saveListing(path, account, body, headers = {}) {
  return request(path, account, {
    method: "PATCH",
    headers: { origin: appOrigin, "content-type": "application/json", ...headers },
    body: JSON.stringify(body),
  });
}

async function expectJson(response, status) {
  assert.equal(response.status, status, await response.clone().text());
  assert.match(response.headers.get("cache-control"), /no-store/);
  return response.json();
}

test("only approved, signed-in hosts can list or create events", async () => {
  const account = await signIn();
  const body = { requestId: randomUUID(), name: "Unapproved test event", startAt: null };

  assert.equal((await request("/host/events")).status, 307);
  assert.equal((await request("/host/events", account)).status, 404);
  assert.doesNotMatch(await (await request("/account", account)).text(), /Manage your events/);
  assert.equal((await expectJson(await createEvent(undefined, body), 401)).code, "sign_in_required");
  assert.equal((await expectJson(await createEvent(account, body), 403)).code, "host_approval_required");

  const approval = db.collection("hostAccounts").doc(account.uid);
  const firestoreApproval = await fetch(
    `http://127.0.0.1:8080/v1/projects/demo-taal/databases/(default)/documents/hostAccounts?documentId=${account.uid}`,
    {
      method: "POST",
      headers: { authorization: `Bearer ${account.idToken}`, "content-type": "application/json" },
      body: JSON.stringify({ fields: { approved: { booleanValue: true } } }),
    },
  );
  assert.equal(firestoreApproval.status, 403);
  await exec(process.execPath, ["scripts/approve-test-host.mjs", account.uid]);
  assert.equal((await request("/host/events", account)).status, 200);
  assert.match(await (await request("/account", account)).text(), /Manage your events/);
  assert.equal((await expectJson(await createEvent(account, body, { origin: "https://example.test" }), 403)).code, "invalid_origin");
  assert.equal((await expectJson(await createEvent(account, body, { "content-type": "text/plain" }), 415)).code, "invalid_content_type");

  const invalid = { ...body, name: "  ", startAt: "2031-02-30T11:00:00.000Z", capacity: 1.5 };
  const error = await expectJson(await createEvent(account, invalid), 400);
  assert.equal(error.code, "invalid_input");
  assert.deepEqual(Object.keys(error.fields).sort(), ["capacity", "name", "startAt"]);
  const past = await expectJson(await createEvent(account, { ...body, startAt: new Date().toISOString() }), 400);
  assert.equal(past.code, "invalid_input");
  assert.match(past.fields.startAt, /in the future/);
  assert.equal((await db.collection("events").where("ownerUid", "==", account.uid).get()).size, 0);

  await approval.delete();
  assert.equal((await request("/host/events", account)).status, 404);
  assert.equal((await expectJson(await createEvent(account, body), 403)).code, "host_approval_required");
});

test("a created event appears only for its host and preserves guest access when hidden", async () => {
  const [host, otherHost, guest] = await Promise.all([signIn(), signIn(), signIn()]);
  await Promise.all([host, otherHost].map(({ uid }) => db.collection("hostAccounts").doc(uid).create({})));

  const startAt = new Date(Date.now() + 86_400_000).toISOString();
  const body = { requestId: randomUUID(), name: " First host event ", startAt, capacity: 3, ownerUid: otherHost.uid };
  const responses = await Promise.all([createEvent(host, body), createEvent(host, body)]);
  assert.deepEqual(responses.map(({ status }) => status).sort(), [200, 201]);
  const [event, replay] = await Promise.all(responses.map((response) => expectJson(response, response.status)));
  assert.deepEqual(event, replay);
  assert.deepEqual(event, { eventId: event.eventId, name: body.name.trim(), startAt, capacity: 3 });
  assert.match(event.eventId, /^[a-z0-9]+(?:-[a-z0-9]+)*$/);
  assert.equal((await db.collection("events").doc(event.eventId).get()).get("ownerUid"), host.uid);
  assert.equal((await db.collection("events").where("ownerUid", "==", host.uid).get()).size, 1);
  const changed = { ...body, capacity: 4 };
  assert.equal((await expectJson(await createEvent(host, changed), 409)).code, "request_conflict");

  const other = await expectJson(await createEvent(otherHost, {
    requestId: body.requestId, name: "Second host event", startAt: null,
  }), 201);
  assert.notEqual(other.eventId, event.eventId);
  assert.equal(other.startAt, null);
  assert.equal(other.capacity, null);

  const invitesPath = `/host/events/${event.eventId}/invites`;
  for (const [account, own, foreign] of [[host, event, other], [otherHost, other, event]]) {
    const page = await request("/host/events", account);
    assert.equal(page.status, 200);
    assert.match(page.headers.get("cache-control"), /no-store/);
    const html = await page.text();
    assert.ok(html.includes(own.name));
    assert.ok(html.includes(`/host/events/${own.eventId}/invites`));
    assert.ok(!html.includes(foreign.name));
    assert.ok(!html.includes(foreign.eventId));
  }
  assert.equal((await request(invitesPath, otherHost)).status, 404);
  assert.equal((await request(invitesPath, host)).status, 200);

  const pagePath = `/events/${event.eventId}`;
  const apiPath = `/api${pagePath}`;
  const listingPath = `/api/host/events/${event.eventId}/listing`;
  assert.match(await (await request("/host/events", host)).text(), /Hidden from discovery/);
  for (const [actor, status, code] of [
    [undefined, 401, "sign_in_required"],
    [otherHost, 404, "event_unavailable"],
    [guest, 404, "event_unavailable"],
  ]) {
    assert.equal((await expectJson(await saveListing(listingPath, actor, { listed: true }), status)).code, code);
  }
  for (const body of [null, {}, { listed: "true" }, { listed: true, ownerUid: otherHost.uid }]) {
    assert.equal((await expectJson(await saveListing(listingPath, host, body), 400)).code, "invalid_input");
  }
  const list = { listed: true };
  assert.equal((await expectJson(await saveListing(listingPath, host, list, { origin: "https://example.test" }), 403)).code, "invalid_origin");
  assert.equal((await expectJson(await saveListing(listingPath, host, list, { "content-type": "text/plain" }), 415)).code, "invalid_content_type");
  assert.match(await (await request("/host/events", host)).text(), /Hidden from discovery/);

  assert.equal((await request(pagePath, guest)).status, 404);
  assert.equal((await request(apiPath, guest)).status, 404);
  const slug = "test-guest-link";
  const invite = await expectJson(await post(`/api${invitesPath}`, host, { slug }), 201);
  assert.equal(invite.expiresAt, startAt);
  assert.deepEqual(await expectJson(await post("/api/invites/redeem", guest, {
    invite: `${slug}-${invite.token}`,
  }), 200), { eventId: event.eventId });
  assert.deepEqual(await expectJson(await request(apiPath, guest), 200), {
    name: event.name, role: "guest", rsvpStatus: "none",
  });
  assert.deepEqual(await expectJson(await post(`${apiPath}/rsvp`, guest), 200), { rsvpStatus: "confirmed" });
  assert.deepEqual(await expectJson(await request(apiPath, guest), 200), {
    name: event.name, role: "guest", rsvpStatus: "confirmed", details: { startAt }, songRequestsOpen: true,
  });
  assert.equal((await expectJson(await saveListing(listingPath, guest, list), 404)).code, "event_unavailable");

  assert.deepEqual(await expectJson(await saveListing(listingPath, host, list), 200), list);
  assert.deepEqual(await expectJson(await saveListing(listingPath, host, list), 200), list);
  assert.match(await (await request("/host/events", host)).text(), /Listed for discovery/);
  const hide = { listed: false };
  assert.deepEqual(await expectJson(await saveListing(listingPath, host, hide), 200), hide);
  assert.match(await (await request("/host/events", host)).text(), /Hidden from discovery/);

  const audit = await db.collection("events").doc(event.eventId).collection("auditEntries").orderBy("createdAt").get();
  assert.deepEqual(audit.docs.map((doc) => [doc.get("action"), doc.get("actorUid"), doc.get("listed")]), [
    ["event_listing_visibility_updated", host.uid, true],
    ["event_listing_visibility_updated", host.uid, false],
  ]);
  assert.deepEqual(await expectJson(await request(apiPath, guest), 200), {
    name: event.name, role: "guest", rsvpStatus: "confirmed", details: { startAt }, songRequestsOpen: true,
  });
  assert.deepEqual(await expectJson(await post("/api/invites/redeem", otherHost, {
    invite: `${slug}-${invite.token}`,
  }), 200), { eventId: event.eventId });
});

test("hosts edit featured artists independently of listing visibility", async (t) => {
  const [host, guest] = await Promise.all([signIn(), signIn()]);
  const profileId = randomUUID();
  const approval = db.collection("hostAccounts").doc(host.uid);
  await approval.create({ profileId });
  const { eventId } = await expectJson(await createEvent(host, {
    requestId: randomUUID(), name: "Featured artist test event", startAt: null,
  }), 201);
  const event = db.collection("events").doc(eventId);
  t.after(() => Promise.all([db.recursiveDelete(event), approval.delete()]));

  const pagePath = `/events/${eventId}`;
  const listingPath = `/api/host${pagePath}/listing`;
  const featuredArtists = ["Cloud Quartet", "Écho 🎷"];
  const update = { featuredArtists: [" Cloud Quartet ", " ", "Écho 🎷"] };
  for (const invalid of [
    { featuredArtists: "Cloud Quartet" }, { featuredArtists: [19] },
    { featuredArtists: ["a", "b", "c", "d"] }, { featuredArtists: ["a".repeat(101)] },
    { featuredArtists: ["a\nb"] }, { listed: true, featuredArtists },
  ]) {
    assert.equal((await expectJson(await saveListing(listingPath, host, invalid), 400)).code, "invalid_input");
  }
  const disallowedCodePoints = [
    0x0000, 0x0009, 0x000d, 0x007f, 0x0085, // Control characters
    0x00ad, 0x061c, // Format characters
    0x2028, 0x2029, // Line and paragraph separators
    0x202a, 0x202b, 0x202c, 0x202d, 0x202e, // Bidirectional formatting
    0x2066, 0x2067, 0x2068, 0x2069, // Bidirectional isolates
    0x200b, 0x200c, 0x200d, 0xfeff, // Zero-width characters
  ];
  for (const codePoint of disallowedCodePoints) {
    const invalid = { featuredArtists: [`${String.fromCodePoint(codePoint)}Cloud Quartet`] };
    const response = await saveListing(listingPath, host, invalid);
    assert.equal(response.status, 400, `Expected rejection of U+${codePoint.toString(16).toUpperCase()}`);
    assert.equal((await response.json()).code, "invalid_input");
  }
  assert.equal((await expectJson(await saveListing(listingPath, guest, update), 404)).code, "event_unavailable");
  assert.deepEqual(await expectJson(await saveListing(listingPath, host, update), 200), { featuredArtists });
  assert.equal((await request(pagePath, guest)).status, 404);
  const hostHtml = await (await request("/host/events", host)).text();
  assert.match(hostHtml, /Save featured artists/);
  assert.match(hostHtml, /value="Cloud Quartet"/);

  assert.deepEqual(await expectJson(await saveListing(listingPath, host, { listed: true }), 200), { listed: true });
  assert.deepEqual(await expectJson(await request(`/api${pagePath}`, guest), 200), {
    eventId, name: "Featured artist test event", hostProfileId: profileId, role: "preview", featuredArtists,
  });
  for (const path of ["/", `/hosts/${profileId}`, pagePath]) {
    const page = await request(path, guest);
    assert.equal(page.status, 200);
    assert.match((await page.text()).replaceAll("<!-- -->", ""),
      /Featured artists<\/strong> Cloud Quartet · Écho 🎷/);
  }
  assert.doesNotMatch(await (await request(pagePath)).text(), /Cloud Quartet/);

  const clear = { featuredArtists: [] };
  assert.deepEqual(await expectJson(await saveListing(listingPath, host, clear), 200), clear);
  assert.equal((await event.get()).get("featuredArtists"), undefined);
  assert.doesNotMatch(await (await request(pagePath, guest)).text(), /Featured artists/);
  const audit = await event.collection("auditEntries").where("action", "==", "event_featured_artists_updated").get();
  assert.equal(audit.size, 2);
  assert.ok(audit.docs.every((entry) => entry.get("actorUid") === host.uid));
});

test("an owner who loses host approval can hide their listed events from their account", async (t) => {
  const [host, guest] = await Promise.all([signIn(), signIn()]);
  const approval = db.collection("hostAccounts").doc(host.uid);
  await approval.create({});
  const { eventId, name } = await expectJson(await createEvent(host, {
    requestId: randomUUID(), name: "Listed event after approval loss", startAt: null,
  }), 201);
  const event = db.collection("events").doc(eventId);
  const hiddenEvent = db.collection("events").doc(`test-${randomUUID()}`);
  await hiddenEvent.create({ ownerUid: host.uid, name: "Already hidden event", startAt: null });
  t.after(() => Promise.all([db.recursiveDelete(event), hiddenEvent.delete(), approval.delete()]));

  const pagePath = `/events/${eventId}`;
  const listingPath = `/api/host${pagePath}/listing`;
  assert.deepEqual(await expectJson(await saveListing(listingPath, host, { listed: true }), 200), { listed: true });

  await approval.delete();
  const account = await request("/account", host);
  assert.equal(account.status, 200);
  const html = await account.text();
  assert.match(html, /Your listed events/);
  assert.ok(html.includes(`aria-label="Hide event: ${name}"`));
  assert.doesNotMatch(html, /Already hidden event|Manage your events|Save featured artists|List event/);
  assert.equal((await request("/host/events", host)).status, 404);
  assert.doesNotMatch(await (await request("/account", guest)).text(), /Your listed events|Listed event after approval loss/);
  assert.equal((await request(pagePath, guest)).status, 200);

  const hide = { listed: false };
  assert.equal((await expectJson(await saveListing(listingPath, guest, hide), 404)).code, "event_unavailable");
  assert.deepEqual(await expectJson(await saveListing(listingPath, host, hide), 200), hide);
  assert.equal((await request(pagePath, guest)).status, 404);
  assert.doesNotMatch(await (await request("/", guest)).text(), /Listed event after approval loss/);
  assert.doesNotMatch(await (await request("/account", host)).text(), /Your listed events/);
  assert.equal((await expectJson(await saveListing(listingPath, host, { listed: true }), 404)).code, "event_unavailable");
  assert.equal((await expectJson(await saveListing(listingPath, host, {
    featuredArtists: ["Cloud Quartet"],
  }), 404)).code, "event_unavailable");
});

import assert from "node:assert/strict";
import { execFile } from "node:child_process";
import { createHash, randomUUID } from "node:crypto";
import process from "node:process";
import test from "node:test";
import { promisify } from "node:util";
import { initializeApp } from "firebase-admin/app";
import { getFirestore, Timestamp } from "firebase-admin/firestore";
import { appOrigin, signIn } from "./emulator-session.mjs";

process.env.FIRESTORE_EMULATOR_HOST = "127.0.0.1:8080";
const db = getFirestore(initializeApp({ projectId: "demo-taal" }));
const exec = promisify(execFile);

async function saveDisplayName(account, body, status, headers = {}) {
  const response = await fetch(`${appOrigin}/api/host/profile`, {
    method: "PATCH",
    headers: {
      origin: appOrigin,
      "content-type": "application/json",
      ...(account && { cookie: account.cookie }),
      ...headers,
    },
    body: JSON.stringify(body),
  });
  assert.equal(response.status, status, await response.clone().text());
  assert.match(response.headers.get("cache-control"), /no-store/);
  return response.json();
}

async function accountPage(account) {
  const response = await fetch(`${appOrigin}/account`, { headers: { cookie: account.cookie } });
  assert.equal(response.status, 200);
  return response.text();
}

test("display name editing requires a verified session and current host approval", async (t) => {
  const account = await signIn();
  const host = db.collection("hostAccounts").doc(account.uid);
  t.after(() => host.delete());

  const body = { displayName: "Host Name" };
  assert.equal((await saveDisplayName(null, body, 401)).code, "sign_in_required");
  assert.equal((await saveDisplayName({ cookie: "bad-session" }, body, 401)).code, "sign_in_required");
  assert.equal((await saveDisplayName(account, body, 403)).code, "host_approval_required");
  assert.doesNotMatch(await accountPage(account), /name="displayName"/);
  assert.equal((await host.get()).exists, false);

  await host.create({});
  assert.match(await accountPage(account), /Host display name/);
  await host.delete();

  assert.equal((await saveDisplayName(account, body, 403)).code, "host_approval_required");
  assert.equal((await host.get()).exists, false);
});

test("an approved host can save and update only their own display name", async (t) => {
  const [account, other] = await Promise.all([signIn(), signIn()]);
  const host = db.collection("hostAccounts").doc(account.uid);
  const otherHost = db.collection("hostAccounts").doc(other.uid);
  t.after(() => Promise.all([host.delete(), otherHost.delete()]));
  await db.batch().create(host, { approvalNote: "Pilot" }).create(otherHost, { displayName: "Other Host" }).commit();

  const body = { displayName: "  Taal Host  " };
  assert.equal((await saveDisplayName(account, body, 403, { origin: "https://example.test" })).code, "invalid_origin");
  assert.equal((await saveDisplayName(account, body, 415, { "content-type": "text/plain" })).code, "invalid_content_type");
  for (const displayName of ["   ", "Multiline\nName", "x".repeat(121), 42]) {
    assert.equal((await saveDisplayName(account, { displayName }, 400)).code, "invalid_input");
  }
  assert.equal((await saveDisplayName(account, { ...body, uid: other.uid }, 400)).code, "invalid_input");
  assert.deepEqual((await host.get()).data(), { approvalNote: "Pilot" });

  assert.deepEqual(await saveDisplayName(account, body, 200), { displayName: "Taal Host" });
  assert.match(await accountPage(account), /value="Taal Host"/);
  assert.deepEqual(await saveDisplayName(account, { displayName: "नया नाम" }, 200), { displayName: "नया नाम" });
  assert.deepEqual((await host.get()).data(), { approvalNote: "Pilot", displayName: "नया नाम" });
  assert.deepEqual((await otherHost.get()).data(), { displayName: "Other Host" });
});

test("profile provisioning is stable and preserves existing host fields", async (t) => {
  const account = await signIn();
  const host = db.collection("hostAccounts").doc(account.uid);
  t.after(() => host.delete());
  await host.create({ displayName: "Existing Name" });

  await exec(process.execPath, ["scripts/approve-test-host.mjs", account.uid]);
  const profileId = (await host.get()).get("profileId");
  assert.match(profileId, /^[0-9a-f-]{36}$/);
  assert.notEqual(profileId, account.uid);
  await exec(process.execPath, ["scripts/approve-test-host.mjs", account.uid]);
  assert.deepEqual((await host.get()).data(), { displayName: "Existing Name", profileId });
  assert.ok((await accountPage(account)).includes(`href="/hosts/${profileId}"`));
});

test("profile pages and navigation data show only the viewer’s eligible events", async (t) => {
  const [owner, viewer, blocked] = await Promise.all([signIn(), signIn(), signIn()]);
  const profileId = randomUUID();
  const host = db.collection("hostAccounts").doc(owner.uid);
  const eventRef = () => db.collection("events").doc(`test-${randomUUID()}`);
  const listed = eventRef();
  const second = eventRef();
  const hidden = eventRef();
  const unrelated = eventRef();
  const bannerId = randomUUID();
  const referenceId = randomUUID();
  const now = Timestamp.fromDate(new Date("2035-03-01T00:00:00Z"));
  const blockedKey = createHash("sha256").update(blocked.uid).digest("hex");
  const profilePath = `/hosts/${profileId}`;
  const eventPath = `/events/${listed.id}`;
  const email = "private-host@example.test";
  const phone = "+12025550123";
  const location = "Private Profile Test Venue";
  const bannerPath = "private/banner.webp";
  const referencePath = "private/reference.webp";
  const privateFields = [email, phone, location, "2035-03-01", referenceId, owner.uid, bannerPath, referencePath];
  t.after(() => Promise.all([host.delete(), db.recursiveDelete(listed), second.delete(), hidden.delete(), unrelated.delete()]));

  await db.batch()
    .create(host, { profileId, displayName: "Profile Test Host", email, phone })
    .create(listed, {
      ownerUid: owner.uid, listed: true, name: "Profile Test Listing", startAt: now,
      privateDetails: { location },
    })
    .create(second, { ownerUid: owner.uid, listed: true, name: "Second Profile Event", startAt: null })
    .create(hidden, { ownerUid: owner.uid, listed: false, name: "Hidden Profile Event", startAt: null })
    .create(unrelated, { ownerUid: randomUUID(), listed: true, name: "Unrelated Profile Event", startAt: null })
    .create(listed.collection("participants").doc(blockedKey), { membershipStatus: "removed", blockedAt: now })
    .create(listed.collection("media").doc("photo"), { id: bannerId, kind: "photo", alt: "Listing banner", objectPath: bannerPath })
    .create(listed.collection("media").doc(referenceId), { id: referenceId, kind: "reference", objectPath: referencePath })
    .commit();

  function get(path, account, headers = {}) {
    return fetch(appOrigin + path, { headers: { ...(account && { cookie: account.cookie }), ...headers } });
  }

  for (const headers of [{}, { RSC: "1" }]) {
    const signedOut = await get(profilePath, null, headers);
    assert.equal(signedOut.status, 200);
    assert.match(signedOut.headers.get("cache-control"), /no-store/);
    const response = await signedOut.text();
    assert.match(response, /Sign in to view the host profile/);
    assert.doesNotMatch(response, /Profile Test Host|Profile Test Listing/);
  }

  assert.equal((await get("/hosts/invalid", viewer)).status, 404);
  assert.equal((await get(`/hosts/${randomUUID()}`, viewer)).status, 404);
  const profile = await get(profilePath, viewer);
  assert.equal(profile.status, 200);
  assert.match(profile.headers.get("cache-control"), /no-store/);
  const html = await profile.text();
  assert.match(html, /<h1>Profile Test Host<\/h1>/);
  assert.match(html, /Second Profile Event/);
  assert.ok(html.includes(`href="${eventPath}"`));
  assert.ok(html.includes(`src="/api${eventPath}/media/${bannerId}"`));

  const profileData = await get(profilePath, viewer, { RSC: "1" });
  assert.equal(profileData.status, 200);
  assert.match(profileData.headers.get("content-type"), /text\/x-component/);
  assert.match(profileData.headers.get("cache-control"), /no-store/);
  const payload = await profileData.text();
  assert.match(payload, /Profile Test Listing/);
  for (const value of [...privateFields, "Hidden Profile Event", "Unrelated Profile Event"]) {
    assert.ok(!html.includes(value) && !payload.includes(value), `Profile exposed ${value}`);
  }

  const blockedProfile = await get(profilePath, blocked);
  assert.equal(blockedProfile.status, 200);
  const blockedHtml = await blockedProfile.text();
  assert.match(blockedHtml, /<h1>Profile Test Host<\/h1>/);
  assert.match(blockedHtml, /Second Profile Event/);
  assert.doesNotMatch(blockedHtml, /Profile Test Listing/);

  for (const path of ["/", eventPath]) {
    assert.ok((await (await get(path, viewer)).text()).includes(`href="${profilePath}"`));
  }
  assert.ok(!(await (await get("/", blocked)).text()).includes(`href="${eventPath}"`));
  assert.equal((await get(eventPath, blocked)).status, 404);
  const preview = await get(`/api${eventPath}`, viewer);
  assert.equal(preview.status, 200);
  assert.deepEqual(await preview.json(), {
    role: "preview", eventId: listed.id, name: "Profile Test Listing",
    banner: { id: bannerId, kind: "photo", alt: "Listing banner" }, hostDisplayName: "Profile Test Host", hostProfileId: profileId,
  });

  await saveDisplayName(owner, { displayName: "Renamed Profile Host" }, 200);
  assert.match(await (await get(profilePath, viewer)).text(), /<h1>Renamed Profile Host<\/h1>/);
  const hide = await fetch(`${appOrigin}/api/host${eventPath}/listing`, {
    method: "PATCH",
    headers: { origin: appOrigin, cookie: owner.cookie, "content-type": "application/json" },
    body: JSON.stringify({ listed: false }),
  });
  assert.equal(hide.status, 200);
  assert.doesNotMatch(await (await get(profilePath, viewer)).text(), /Profile Test Listing/);

  await host.delete();
  assert.equal((await get(profilePath, viewer)).status, 404);
  assert.ok(!(await (await get("/", viewer)).text()).includes(`href="${profilePath}"`));
});

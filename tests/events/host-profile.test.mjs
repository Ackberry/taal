import assert from "node:assert/strict";
import process from "node:process";
import test from "node:test";
import { initializeApp } from "firebase-admin/app";
import { getFirestore } from "firebase-admin/firestore";
import { appOrigin, signIn } from "./emulator-session.mjs";

process.env.FIRESTORE_EMULATOR_HOST = "127.0.0.1:8080";
const db = getFirestore(initializeApp({ projectId: "demo-taal" }));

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

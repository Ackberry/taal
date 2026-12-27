import assert from "node:assert/strict";
import test from "node:test";
import { pilotConfig, verifyAccess } from "../scripts/verify-firebase-pilot.mjs";

test("requires an explicit matching project, default bucket, API key and no emulators", () => {
  const env = {
    NEXT_PUBLIC_FIREBASE_PROJECT_ID: "example-pilot",
    NEXT_PUBLIC_FIREBASE_API_KEY: "fake",
    FIREBASE_STORAGE_BUCKET: "example-pilot.firebasestorage.app",
  };
  assert.equal(pilotConfig(env, "example-pilot").projectId, "example-pilot");
  assert.throws(() => pilotConfig(env));
  assert.throws(() => pilotConfig(env, "other"));
  for (const overrides of [
    { FIREBASE_STORAGE_BUCKET: "other.appspot.com" }, { NEXT_PUBLIC_FIREBASE_API_KEY: "" },
    { FIRESTORE_EMULATOR_HOST: "localhost" }, { NEXT_PUBLIC_FIREBASE_AUTH_EMULATOR_URL: "localhost" },
  ]) assert.throws(() => pilotConfig({ ...env, ...overrides }, "example-pilot"));
});

function fixture() {
  let uid, data, image;
  const calls = [];
  const removed = [];
  const reject = code => Promise.reject(Object.assign(new Error("sensitive detail"), { code }));
  const access = {
    signIn: async () => { calls.push("signIn"); return "token"; },
    readEvent: () => { calls.push("read"); return reject("permission-denied"); },
    updateEvent: () => { calls.push("update"); return reject("permission-denied"); },
    download: () => { calls.push("download"); return reject("storage/unauthorized"); },
    upload: bytes => {
      calls.push("upload");
      assert.notDeepEqual(bytes, image);
      return reject("storage/unauthorized");
    },
  };
  const options = {
    auth: {
      createUser: async user => { uid = user.uid; },
      createCustomToken: async () => "custom",
      verifyIdToken: async () => ({ uid }),
      deleteUser: async () => { removed.push("user"); uid = undefined; },
      getUser: () => uid ? Promise.resolve({ uid }) : reject("auth/user-not-found"),
    },
    event: {
      id: "event", path: "events/event",
      create: async value => { data = value; },
      get: async () => ({ exists: !!data, data: () => ({ ...data }) }),
      delete: async () => { removed.push("event"); data = undefined; },
    },
    images: {
      save: async (id, bytes) => {
        image = bytes;
        return { objectPath: `events/${id}/image.webp` };
      },
      download: () => image ? Promise.resolve(image) : reject(404),
      remove: async () => { removed.push("image"); image = undefined; },
    },
    client: (event, path) => {
      assert.equal(event, "events/event");
      assert.equal(path, "events/event/image.webp");
      assert.equal(data.listed, false);
      return access;
    },
    report: () => {},
  };
  return { options, access, calls, removed };
}

test("checks both identities against the same resources and removes all fixtures", async () => {
  const { options, calls, removed } = fixture();
  await verifyAccess(options);
  const operations = ["read", "update", "download", "upload"];
  assert.deepEqual(calls, [...operations, "signIn", ...operations]);
  assert.deepEqual(removed, ["image", "event", "user"]);
});

test("unexpected access and missing objects both fail without leaking errors", async () => {
  for (const result of [async () => {}, async () => { throw new Error("sensitive detail"); }]) {
    const { options, access, removed } = fixture();
    access.download = result;
    await assert.rejects(verifyAccess(options), { message: "Failed checks: anonymous download" });
    assert.deepEqual(removed, ["image", "event", "user"]);
  }
});

test("a mismatched token cannot count as authenticated coverage", async () => {
  const { options, removed } = fixture();
  options.auth.verifyIdToken = async () => ({ uid: "other" });
  await assert.rejects(verifyAccess(options), /verify synthetic sign-in/);
  assert.deepEqual(removed, ["image", "event", "user"]);
});

test("detects changed image bytes even when the client reports denial", async () => {
  const { options } = fixture();
  const download = options.images.download;
  let reads = 0;
  options.images.download = () => ++reads === 2 ? Promise.resolve(null) : download();
  await assert.rejects(verifyAccess(options), /compare after client attempts/);
});

test("never deletes a colliding event", async () => {
  const { options, removed } = fixture();
  options.event.create = async () => { throw new Error("already exists"); };
  await assert.rejects(verifyAccess(options), /create event/);
  assert.deepEqual(removed, ["user"]);
});

test("reports failed cleanup verification and continues with remaining resources", async () => {
  const { options, removed } = fixture();
  options.images.remove = async () => {};
  await assert.rejects(verifyAccess(options), /image cleanup/);
  assert.deepEqual(removed, ["event", "user"]);
});

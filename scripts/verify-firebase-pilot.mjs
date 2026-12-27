import assert from "node:assert/strict";
import console from "node:console";
import { randomUUID } from "node:crypto";
import process from "node:process";
import { deleteApp as deleteAdminApp } from "firebase-admin/app";
import { getAuth } from "firebase-admin/auth";
import { getFirestore } from "firebase-admin/firestore";
import { deleteApp, initializeApp, setLogLevel } from "firebase/app";
import { initializeAuth, inMemoryPersistence, signInWithCustomToken } from "firebase/auth";
import { doc, getDoc, getFirestore as clientFirestore, updateDoc } from "firebase/firestore/lite";
import { getBytes, getStorage, ref, uploadBytes } from "firebase/storage";
import sharp from "sharp";
import { getFirebaseAdminApp } from "../src/lib/firebase/admin.ts";
import { EventImageStorage } from "../src/lib/firebase/event-image-storage.ts";

class PilotCheckError extends Error {}

export function pilotConfig(env, expectedProject) {
  const { NEXT_PUBLIC_FIREBASE_PROJECT_ID: projectId, NEXT_PUBLIC_FIREBASE_API_KEY: apiKey,
    FIREBASE_STORAGE_BUCKET: storageBucket } = env;
  if (!projectId || projectId !== expectedProject || projectId.startsWith("demo-") || !apiKey ||
      ![`${projectId}.appspot.com`, `${projectId}.firebasestorage.app`].includes(storageBucket) ||
      Object.keys(env).some(key => env[key] && /EMULATOR_(HOST|URL)$/.test(key))) {
    throw new PilotCheckError("Check the explicit pilot project, Web API key, default bucket and emulator settings.");
  }
  return { projectId, apiKey, storageBucket };
}

function clientAccess(app, eventPath, imagePath) {
  const auth = initializeAuth(app, { persistence: inMemoryPersistence });
  const event = doc(clientFirestore(app), eventPath);
  const image = ref(getStorage(app), imagePath);
  return {
    async signIn(token) {
      const { user } = await signInWithCustomToken(auth, token);
      return user.getIdToken();
    },
    readEvent: () => getDoc(event),
    updateEvent: () => updateDoc(event, { name: "Unexpected client edit" }),
    download: () => getBytes(image),
    upload: bytes => uploadBytes(image, bytes, { contentType: "image/webp" }),
  };
}

export async function verifyAccess({ auth, event, images, client, report }) {
  const uid = randomUUID();
  const data = { ownerUid: uid, name: "Synthetic access check", listed: false, startAt: null, capacity: null };
  const webp = background => sharp({ create: { width: 2, height: 2, channels: 3, background } }).webp().toBuffer();
  const original = await webp("red");
  const replacement = await webp("blue");
  const cleanup = [];
  const failures = [];
  let step = "create synthetic user";
  try {
    await auth.createUser({ uid });
    cleanup.push(["user", async () => {
      await auth.deleteUser(uid);
      await assert.rejects(auth.getUser(uid), { code: "auth/user-not-found" });
    }]);

    step = "create event";
    await event.create(data);
    cleanup.push(["event", async () => {
      await event.delete();
      assert.equal((await event.get()).exists, false);
    }]);

    step = "create image";
    const { objectPath } = await images.save(event.id, original);
    cleanup.push(["image", async () => {
      await images.remove(objectPath);
      await assert.rejects(images.download(objectPath), { code: 404 });
    }]);

    async function compare() {
      assert.deepEqual((await event.get()).data(), data);
      assert.deepEqual(await images.download(objectPath), original);
    }
    step = "server readback";
    await compare();
    report("Server readback matched");
    step = "initialize client";
    const access = client(event.path, objectPath);
    for (const mode of ["anonymous", "signed-in"]) {
      if (mode === "signed-in") {
        step = "verify synthetic sign-in";
        const token = await access.signIn(await auth.createCustomToken(uid));
        assert.equal((await auth.verifyIdToken(token)).uid, uid);
      }
      for (const [operation, code] of [
        ["readEvent", "permission-denied"], ["updateEvent", "permission-denied"],
        ["download", "storage/unauthorized"], ["upload", "storage/unauthorized"],
      ]) {
        step = `${mode} ${operation}`;
        await assert.rejects(access[operation](replacement), { code });
        report(`${step} denied`);
      }
    }
    step = "compare after client attempts";
    await compare();
    report("Event and image unchanged");
  } catch {
    failures.push(step);
  } finally {
    for (const [name, remove] of cleanup.reverse()) {
      try {
        await remove();
        report(`Verified ${name} cleanup`);
      } catch {
        failures.push(`${name} cleanup`);
      }
    }
  }
  // SDK errors and assertion diffs can contain credentials or document contents.
  if (failures.length) throw new PilotCheckError(`Failed checks: ${failures.join(", ")}`);
}

async function main() {
  const config = pilotConfig(process.env, process.argv[2]);
  // Firestore Lite logs request URLs (including the API key) for expected denials.
  setLogLevel("silent");
  const admin = getFirebaseAdminApp();
  const app = initializeApp(config);
  try {
    await verifyAccess({
      auth: getAuth(admin),
      event: getFirestore(admin).collection("events").doc(randomUUID()),
      images: new EventImageStorage(admin),
      client: (event, image) => clientAccess(app, event, image),
      report: console.log,
    });
  } finally {
    await Promise.all([deleteApp(app), deleteAdminApp(admin)]);
  }
}

if (import.meta.main) {
  main().catch(error => {
    if (error instanceof PilotCheckError) console.error(error.message);
    console.error("Pilot verification failed. Check the target, runtime configuration and cleanup.");
    process.exitCode = 1;
  });
}

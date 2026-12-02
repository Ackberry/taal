import console from "node:console";
import { randomUUID } from "node:crypto";
import process from "node:process";
import { initializeApp } from "firebase-admin/app";
import { getAuth } from "firebase-admin/auth";
import { FieldValue, getFirestore } from "firebase-admin/firestore";
import { isHostProfileId } from "../src/lib/events/host-profile-record.ts";

const [uid] = process.argv.slice(2);
if (!uid) {
  console.error("Usage: npm run approve:test-host -- <host-uid>");
  process.exit(1);
}

process.env.FIREBASE_AUTH_EMULATOR_HOST = "127.0.0.1:9099";
process.env.FIRESTORE_EMULATOR_HOST = "127.0.0.1:8080";
const app = initializeApp({ projectId: "demo-taal" });

try {
  await getAuth(app).getUser(uid);
  const db = getFirestore(app);
  const host = db.collection("hostAccounts").doc(uid);
  await db.runTransaction(async (transaction) => {
    const snapshot = await transaction.get(host);
    if (!snapshot.exists) {
      transaction.create(host, { approvedAt: FieldValue.serverTimestamp(), profileId: randomUUID() });
    } else if (!isHostProfileId(snapshot.get("profileId"))) {
      transaction.update(host, { profileId: randomUUID() });
    }
  });
  console.log("Test host approved. Open http://localhost:3000/host/events.");
} catch (error) {
  console.error("Couldn’t approve the test host. Check that both emulators are running and the user exists.", error.code);
  process.exitCode = 1;
}

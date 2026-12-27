import "server-only";

import { createCipheriv, createDecipheriv, randomBytes } from "node:crypto";
import type { Firestore } from "firebase-admin/firestore";

const tokenPattern = /^[A-Za-z0-9_-]{39,2040}$/;
const keyPattern = /^[A-Za-z0-9_-]{43}$/;

// Keep the key in the server-only session record. A cursor can point to a blocked listing.
export async function discoveryCursorKey(db: Firestore, sessionKey: string): Promise<Buffer | null> {
  const ref = db.collection("authSessions").doc(sessionKey);
  return db.runTransaction(async (transaction) => {
    const session = await transaction.get(ref);
    if (!session.exists) return null;
    const current: unknown = session.get("discoveryCursorKey");
    if (typeof current === "string" && keyPattern.test(current)) return Buffer.from(current, "base64url");
    const key = randomBytes(32);
    transaction.update(ref, { discoveryCursorKey: key.toString("base64url") });
    return key;
  });
}

export function encodeDiscoveryCursor(eventId: string, key: Buffer): string {
  const iv = randomBytes(12);
  const cipher = createCipheriv("aes-256-gcm", key, iv);
  const data = Buffer.concat([cipher.update(eventId, "utf8"), cipher.final()]);
  return Buffer.concat([iv, cipher.getAuthTag(), data]).toString("base64url");
}

export function decodeDiscoveryCursor(token: string, key: Buffer): string | null {
  if (!tokenPattern.test(token)) return null;
  const value = Buffer.from(token, "base64url");
  if (value.toString("base64url") !== token) return null;
  try {
    const decipher = createDecipheriv("aes-256-gcm", key, value.subarray(0, 12));
    decipher.setAuthTag(value.subarray(12, 28));
    return Buffer.concat([decipher.update(value.subarray(28)), decipher.final()]).toString("utf8");
  } catch {
    return null;
  }
}

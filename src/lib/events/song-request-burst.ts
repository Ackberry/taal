import "server-only";

import { createHash } from "node:crypto";
import { Timestamp } from "firebase-admin/firestore";

/** New song requests one browser can send for an event in each window. */
export const songRequestBurstLimit = 5;
/** Length of the per-browser window, which starts with the first counted request. */
export const songRequestBurstWindowMs = 10 * 60 * 1_000;

/**
 * Stored at `events/{eventId}/songRequestBursts/{browserKey}`. `expiresAt` ends the window and is the
 * field Firestore TTL deletes expired windows by.
 */
export type SongRequestBurst = { count: number; expiresAt: Timestamp };

/**
 * Identifies a browser by its Taal session. Each sign-in in a browser gets its own session, so another
 * browser has its own limit. The session record ID is hashed again so the limit does not reuse it as a key.
 */
export function songRequestBurstKey(sessionKey: string): string {
  return createHash("sha256").update(`song-request-burst:${sessionKey}`).digest("hex");
}

export type SongRequestBurstCheck =
  | { status: "allowed"; next: SongRequestBurst }
  | { status: "limited"; retryAfter: number };

/** Decides whether one more new request fits the window, and the record to save if it does. */
export function checkSongRequestBurst(saved: SongRequestBurst | undefined, now: number): SongRequestBurstCheck {
  const current = saved && saved.expiresAt.toMillis() > now
    ? saved
    : { count: 0, expiresAt: Timestamp.fromMillis(now + songRequestBurstWindowMs) };
  if (current.count >= songRequestBurstLimit) {
    return { status: "limited", retryAfter: Math.max(1, Math.ceil((current.expiresAt.toMillis() - now) / 1_000)) };
  }
  return { status: "allowed", next: { count: current.count + 1, expiresAt: current.expiresAt } };
}

export function songRequestBurstMessage(retryAfter: number): string {
  const minutes = Math.ceil(retryAfter / 60);
  const wait = retryAfter < 60
    ? `${retryAfter} ${retryAfter === 1 ? "second" : "seconds"}`
    : `${minutes} ${minutes === 1 ? "minute" : "minutes"}`;
  return `You’ve sent several song requests from this browser. Try again in ${wait}.`;
}

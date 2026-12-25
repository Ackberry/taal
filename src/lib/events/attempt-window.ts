import "server-only";

import { Timestamp } from "firebase-admin/firestore";

/** Attempts counted since the window's first one. The count starts over once `resetsAt` passes. */
export type AttemptWindow = { count: number; resetsAt: Timestamp };

export type AttemptCheck =
  | { status: "allowed"; next: AttemptWindow }
  | { status: "rate_limited"; retryAfter: number };

/**
 * Decides whether one more attempt fits the window, and the record to save if it does. Read `saved` and
 * write `next` in one Firestore transaction, so simultaneous attempts can't pass the limit.
 */
export function checkAttempt(
  saved: AttemptWindow | undefined,
  now: number,
  { limit, windowMs }: { limit: number; windowMs: number },
): AttemptCheck {
  const current = saved && saved.resetsAt.toMillis() > now
    ? saved
    : { count: 0, resetsAt: Timestamp.fromMillis(now + windowMs) };
  if (current.count >= limit) {
    return { status: "rate_limited", retryAfter: Math.max(1, Math.ceil((current.resetsAt.toMillis() - now) / 1_000)) };
  }
  return { status: "allowed", next: { count: current.count + 1, resetsAt: current.resetsAt } };
}

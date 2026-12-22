import assert from "node:assert/strict";
import test from "node:test";
import { Timestamp } from "firebase-admin/firestore";
import {
  checkSongRequestBurst, songRequestBurstKey, songRequestBurstLimit, songRequestBurstMessage, songRequestBurstWindowMs,
} from "../../src/lib/events/song-request-burst.ts";

const start = Date.parse("2032-01-01T12:00:00Z");

test("a browser can send up to the limit in one window, which starts with its first request", () => {
  let saved;
  for (let count = 1; count <= songRequestBurstLimit; count++) {
    const check = checkSongRequestBurst(saved, start + count * 1_000);
    assert.equal(check.status, "allowed");
    assert.equal(check.next.count, count);
    assert.equal(check.next.expiresAt.toMillis(), start + 1_000 + songRequestBurstWindowMs);
    saved = check.next;
  }

  const limited = checkSongRequestBurst(saved, start + 60_000);
  assert.deepEqual(limited, { status: "limited", retryAfter: (songRequestBurstWindowMs - 59_000) / 1_000 });
  assert.equal(checkSongRequestBurst(saved, saved.expiresAt.toMillis() - 1).retryAfter, 1);
});

test("an expired window starts over", () => {
  const saved = { count: songRequestBurstLimit, expiresAt: Timestamp.fromMillis(start) };
  const check = checkSongRequestBurst(saved, start);
  assert.equal(check.status, "allowed");
  assert.equal(check.next.count, 1);
  assert.equal(check.next.expiresAt.toMillis(), start + songRequestBurstWindowMs);
});

test("browser keys differ per session and do not reuse the session record ID", () => {
  const key = songRequestBurstKey("a".repeat(64));
  assert.match(key, /^[0-9a-f]{64}$/);
  assert.notEqual(key, "a".repeat(64));
  assert.equal(key, songRequestBurstKey("a".repeat(64)));
  assert.notEqual(key, songRequestBurstKey("b".repeat(64)));
});

test("the limit message names the wait in seconds or minutes", () => {
  assert.match(songRequestBurstMessage(1), /from this browser\. Try again in 1 second\.$/);
  assert.match(songRequestBurstMessage(45), /in 45 seconds\.$/);
  assert.match(songRequestBurstMessage(61), /in 2 minutes\.$/);
  assert.match(songRequestBurstMessage(60), /in 1 minute\.$/);
});

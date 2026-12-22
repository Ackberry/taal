import assert from "node:assert/strict";
import test from "node:test";
import { maxRequesterNameLength, validateRequesterName } from "../../src/lib/events/requester-name.ts";
import { parseSongRequestInput } from "../../src/lib/events/song-request-input.ts";

const trackId = "4uLU6hMCjMI75M1A2tKUQC";

test("requester names are normalized to one trimmed line", () => {
  assert.deepEqual(validateRequesterName("  Sam  "), { status: "valid", name: "Sam" });
  assert.deepEqual(validateRequesterName("Mary   Jane"), { status: "valid", name: "Mary Jane" });
  // A decomposed é is stored in its composed form.
  assert.deepEqual(validateRequesterName("Ame\u0301lie"), { status: "valid", name: "Am\u00e9lie" });
  assert.deepEqual(validateRequesterName("DJ 🎧"), { status: "valid", name: "DJ 🎧" });
  assert.deepEqual(validateRequesterName("👩\u200d🎤"), { status: "valid", name: "👩\u200d🎤" });
  assert.deepEqual(validateRequesterName("x".repeat(maxRequesterNameLength)), {
    status: "valid", name: "x".repeat(maxRequesterNameLength),
  });
});

test("blank, overlong, multiline, and invisible names are rejected", () => {
  for (const value of ["", "   ", "\u00a0\u3000", "\u0301"]) {
    assert.deepEqual(validateRequesterName(value), { status: "blank" }, JSON.stringify(value));
  }
  assert.deepEqual(validateRequesterName("x".repeat(maxRequesterNameLength + 1)), { status: "too_long" });
  // Emoji count as one character each, not as UTF-16 code units.
  assert.equal(validateRequesterName("🎧".repeat(maxRequesterNameLength)).status, "valid");
  for (const value of ["Sam\nJones", "Sam\tJones", "Sam\u2028Jones", "\u202eSam", "Sam\u200b", "\u0000", null, 12, ["Sam"]]) {
    assert.deepEqual(validateRequesterName(value), { status: "invalid" }, JSON.stringify(value));
  }
});

test("song request input accepts only a Spotify track ID and a valid name", () => {
  assert.deepEqual(parseSongRequestInput({ trackId, name: " Sam " }), { trackId, name: "Sam" });
  assert.deepEqual(parseSongRequestInput({ trackId: "short", name: "" }), {
    fields: { trackId: "invalid", name: "blank" },
  });
  assert.deepEqual(parseSongRequestInput({ trackId, name: "Sam\nJones" }), { fields: { name: "invalid" } });
  assert.deepEqual(parseSongRequestInput({ name: "Sam" }), { fields: { trackId: "invalid" } });
  // Track details come from Taal's own Spotify lookup, never from the request body.
  assert.equal(parseSongRequestInput({ trackId, name: "Sam", track: { name: "Forged" } }), null);
  for (const value of [null, "Sam", [trackId, "Sam"], 1]) {
    assert.equal(parseSongRequestInput(value), null, JSON.stringify(value));
  }
});

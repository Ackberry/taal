import assert from "node:assert/strict";
import process from "node:process";
import test from "node:test";
import { localDateTimeValue, parseLocalDateTime } from "../../src/lib/time/browser-time.ts";

test("rejects the local time shared by both New York fall-back instants", () => {
  process.env.TZ = "America/New_York";
  const localStart = "2027-11-07T01:30";
  assert.equal(localDateTimeValue(new Date("2027-11-07T05:30:00Z")), localStart);
  assert.equal(localDateTimeValue(new Date("2027-11-07T06:30:00Z")), localStart);
  assert.equal(parseLocalDateTime(localStart).status, "ambiguous");
});

test("preserves unique times on the fall-back date and rejects a spring-forward gap", () => {
  process.env.TZ = "America/New_York";
  for (const [localStart, utc] of [
    ["2027-11-07T00:30", "2027-11-07T04:30:00.000Z"],
    ["2027-11-07T02:30", "2027-11-07T07:30:00.000Z"],
  ]) {
    const parsed = parseLocalDateTime(localStart);
    assert.equal(parsed.status, "valid");
    assert.equal(parsed.date.toISOString(), utc);
  }
  assert.equal(parseLocalDateTime("2027-03-14T02:30").status, "invalid");
});

test("rejects repeated times when the clock moves back by thirty minutes", () => {
  process.env.TZ = "Australia/Lord_Howe";
  assert.equal(parseLocalDateTime("2027-04-04T01:45").status, "ambiguous");
});

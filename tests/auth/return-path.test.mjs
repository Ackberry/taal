import assert from "node:assert/strict";
import test from "node:test";
import { parseReturnPath, signInHref } from "../../src/lib/auth/return-path.ts";

test("parseReturnPath allows only same-origin relative paths", () => {
  assert.equal(parseReturnPath("/host/events/abc/song-requests/review"), "/host/events/abc/song-requests/review");
  assert.equal(parseReturnPath("/host/events?spotify=sign_in_required"), "/host/events?spotify=sign_in_required");
  assert.equal(parseReturnPath("/host/events/abc/song-requests/review#linked-tracks"),
    "/host/events/abc/song-requests/review#linked-tracks");

  for (const unsafe of [
    undefined,
    null,
    "",
    "host/events",
    "https://evil.example/host/events",
    "http://localhost/host/events",
    "//evil.example/host/events",
    "/host/..//evil.example",
    "/%2e%2e//evil.example",
    "/\\evil.example",
    "/host/events\\other",
    "javascript:alert(1)",
    "/\t/evil.example",
    "/host\r\nLocation: https://evil.example",
  ]) {
    assert.equal(parseReturnPath(unsafe), "/", `expected fallback for ${JSON.stringify(unsafe)}`);
  }
});

test("signInHref omits returnTo for the homepage and encodes safe paths", () => {
  assert.equal(signInHref("/"), "/");
  assert.equal(signInHref("https://evil.example"), "/");
  assert.equal(signInHref("/host/events/abc/song-requests/review"),
    "/?returnTo=%2Fhost%2Fevents%2Fabc%2Fsong-requests%2Freview");
});

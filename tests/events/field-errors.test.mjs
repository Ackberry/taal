import assert from "node:assert/strict";
import test from "node:test";
import {
  isPhoneNumberError, isPlaylistChoiceError, isTrackQueryError, isVerificationCodeError,
} from "../../src/lib/forms/field-errors.ts";

test("only a wrong phone number or code marks the sign-in fields invalid", () => {
  assert.equal(isPhoneNumberError("auth/invalid-phone-number"), true);
  assert.equal(isPhoneNumberError("auth/missing-phone-number"), true);
  assert.equal(isVerificationCodeError("auth/invalid-verification-code"), true);
  assert.equal(isVerificationCodeError("auth/missing-verification-code"), true);
  for (const code of ["auth/too-many-requests", "auth/quota-exceeded", "auth/network-request-failed",
    "auth/code-expired", "auth/internal-error", undefined, null, 400]) {
    assert.equal(isPhoneNumberError(code), false, String(code));
    assert.equal(isVerificationCodeError(code), false, String(code));
  }
  assert.equal(isPhoneNumberError("auth/invalid-verification-code"), false);
  assert.equal(isVerificationCodeError("auth/invalid-phone-number"), false);
});

test("only a refused search text marks the search field invalid", () => {
  assert.equal(isTrackQueryError(400, "invalid_input"), true);
  assert.equal(isTrackQueryError(400, "invalid_track_link"), true);
  for (const [status, code] of [
    [404, "track_unavailable"], [429, "rate_limited"], [503, "spotify_unavailable"], [503, "track_search_unavailable"],
    [401, "sign_in_required"], [403, "confirmed_rsvp_required"], [404, "event_unavailable"], [500, "invalid_input"],
    [400, undefined], [400, "invalid_origin"],
  ]) assert.equal(isTrackQueryError(status, code), false, `${status} ${code}`);
});

test("only an unavailable chosen playlist marks the playlist list invalid", () => {
  assert.equal(isPlaylistChoiceError("playlist_unavailable"), true);
  for (const code of ["spotify_reconnect_required", "spotify_unavailable", "spotify_rate_limited", "sign_in_required",
    "events_unavailable", "invalid_input", undefined]) assert.equal(isPlaylistChoiceError(code), false, String(code));
});

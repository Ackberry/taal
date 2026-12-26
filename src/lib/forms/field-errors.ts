// Which errors are about a value the person typed or chose. Those mark the field `aria-invalid` and link the
// message through `aria-describedby`. Service failures, rate limits, network errors, and empty results don't.
// Each check reads an error code, never the message text.

const phoneCodes = new Set(["auth/invalid-phone-number", "auth/missing-phone-number"]);
const verificationCodes = new Set(["auth/invalid-verification-code", "auth/missing-verification-code"]);
const trackQueryCodes = new Set(["invalid_input", "invalid_track_link"]);

/** A Firebase Auth error code that means the phone number itself is wrong. */
export function isPhoneNumberError(code: unknown): boolean {
  return typeof code === "string" && phoneCodes.has(code);
}

/** A Firebase Auth error code that means the verification code itself is wrong. */
export function isVerificationCodeError(code: unknown): boolean {
  return typeof code === "string" && verificationCodes.has(code);
}

/** A track search or track link response that refused the search text. */
export function isTrackQueryError(status: number, code: unknown): boolean {
  return status === 400 && typeof code === "string" && trackQueryCodes.has(code);
}

/** A playlist save response saying the chosen playlist is no longer available. */
export function isPlaylistChoiceError(code: unknown): boolean {
  return code === "playlist_unavailable";
}

/** The longest first name or nickname a guest can attach to a song request, in Unicode code points. */
export const maxRequesterNameLength = 40;

/** `flagged` comes only from the server, which screens names for slurs after these checks. */
export type RequesterNameProblem = "blank" | "too_long" | "invalid" | "flagged";

export type RequesterNameResult = { status: "valid"; name: string } | { status: RequesterNameProblem };

export const requesterNameProblemMessages: Record<RequesterNameProblem, string> = {
  blank: "Enter your first name or a nickname.",
  too_long: `Use a name of up to ${maxRequesterNameLength} characters.`,
  invalid: "Use letters, numbers, or symbols on one line for your name.",
  flagged: "Choose a different name.",
};

// Control characters (including tabs and line breaks), line and paragraph separators, and invisible
// format characters such as bidi overrides. The zero-width joiner (U+200D) stays allowed for emoji sequences.
const disallowed = /[\p{Cc}\p{Zl}\p{Zp}]|(?!\u200d)\p{Cf}/u;
const visible = /[\p{L}\p{N}\p{S}]/u;

/**
 * Normalizes and checks the first name or nickname shown to the event host with a song request.
 * The value must fit on one line. It is NFC-normalized and trimmed, and inner runs of spaces become one.
 * The browser and server share this check. The server also screens the result with `isScreenedRequesterName`.
 */
export function validateRequesterName(value: unknown): RequesterNameResult {
  if (typeof value !== "string") return { status: "invalid" };
  const normalized = value.normalize("NFC");
  if (disallowed.test(normalized)) return { status: "invalid" };
  const name = normalized.trim().replace(/\s+/gu, " ");
  if (!name) return { status: "blank" };
  if ([...name].length > maxRequesterNameLength) return { status: "too_long" };
  if (!visible.test(name)) return { status: "blank" };
  return { status: "valid", name };
}

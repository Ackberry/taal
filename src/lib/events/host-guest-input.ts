import { normalizeUsPhoneNumber } from "@/lib/auth/phone";

export type GuestSignIn = { kind: "email" | "phone"; value: string };

export function parseGuestSignIn(input: unknown): GuestSignIn | null {
  if (!input || typeof input !== "object" || !("signIn" in input) || typeof input.signIn !== "string") return null;
  const value = input.signIn;
  if (value.length > 254 || /[\p{Cc}\p{Cf}]/u.test(value)) return null;

  const email = value.trim().toLowerCase();
  if (/^[^\s@<>]+@[^\s@<>.]+(?:\.[^\s@<>.]+)+$/.test(email)) return { kind: "email", value: email };

  const phone = normalizeUsPhoneNumber(value);
  return phone ? { kind: "phone", value: phone } : null;
}

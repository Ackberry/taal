const emailPattern = /^[^\s@<>]+@[^\s@<>.]+(?:\.[^\s@<>.]+)+$/;
const invitationIdPattern = /^[0-9a-f]{8}-[0-9a-f]{4}-4[0-9a-f]{3}-[89ab][0-9a-f]{3}-[0-9a-f]{12}$/;

export function normalizeHostInviteEmail(value: unknown) {
  if (typeof value !== "string" || value.length > 254 || /[\p{Cc}\p{Cf}]/u.test(value)) return null;
  const email = value.trim().toLowerCase();
  return emailPattern.test(email) ? email : null;
}

export function isHostInvitationId(value: unknown): value is string {
  return typeof value === "string" && invitationIdPattern.test(value);
}

export type HostInvitationView = {
  id: string;
  email: string;
  expiresAt: string;
  status: "pending" | "revoked" | "accepted";
};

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

export function parseHostInvitationLink(segment: unknown) {
  if (typeof segment !== "string" || segment.length !== 80 || segment[36] !== "-") return null;
  const id = segment.slice(0, 36);
  const token = segment.slice(37);
  return isHostInvitationId(id) && /^[A-Za-z0-9_-]{43}$/.test(token) ? { id, token } : null;
}

export type HostInvitationView = {
  id: string;
  email: string;
  expiresAt: string;
  status: "pending" | "revoked" | "accepted";
};

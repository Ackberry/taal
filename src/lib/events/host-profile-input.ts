export const hostDisplayNameMaxLength = 120;

export function parseHostDisplayName(body: unknown): string | null {
  if (!body || typeof body !== "object" || !("displayName" in body) ||
    Object.keys(body).length !== 1 || typeof body.displayName !== "string") {
    return null;
  }

  const displayName = body.displayName.trim();
  if (!displayName || displayName.length > hostDisplayNameMaxLength || /[\p{Cc}\p{Zl}\p{Zp}]/u.test(displayName)) {
    return null;
  }
  return displayName;
}

const hostProfileIdPattern = /^[0-9a-f]{8}-[0-9a-f]{4}-4[0-9a-f]{3}-[89ab][0-9a-f]{3}-[0-9a-f]{12}$/;

export function isHostProfileId(value: unknown): value is string {
  return typeof value === "string" && hostProfileIdPattern.test(value);
}

export function readHostDisplayName(value: unknown): string | null {
  return typeof value === "string" ? value.trim() || null : null;
}

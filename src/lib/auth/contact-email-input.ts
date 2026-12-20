const emailMaxLength = 254;
const localPartMaxLength = 64;
const localPartPattern = /^[a-z0-9!#$%&'*+/=?^_`{|}~-]+(?:\.[a-z0-9!#$%&'*+/=?^_`{|}~-]+)*$/i;
const domainLabelPattern = /^[a-z0-9](?:[a-z0-9-]{0,61}[a-z0-9])?$/i;

export function parseContactEmail(input: unknown): string | null {
  if (!input || typeof input !== "object" || Array.isArray(input) ||
      Object.keys(input).length !== 1 || !("contactEmail" in input) ||
      typeof input.contactEmail !== "string" || /[\p{Cc}\p{Cf}]/u.test(input.contactEmail)) return null;

  const email = input.contactEmail.trim();
  if (email.length > emailMaxLength) return null;

  const [localPart, domain, ...extra] = email.split("@");
  if (!domain || extra.length || localPart.length > localPartMaxLength || !localPartPattern.test(localPart)) return null;

  const labels = domain.split(".");
  return labels.length > 1 && labels.every((label) => domainLabelPattern.test(label)) ? email : null;
}

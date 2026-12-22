export const eventAnnouncementMaxLength = 2000;

/** Accepts only `{ text }` with nonblank text of at most 2,000 characters after trimming. */
export function parseEventAnnouncement(body: unknown): string | null {
  if (!body || typeof body !== "object" || Array.isArray(body) || !("text" in body) ||
    Object.keys(body).length !== 1 || typeof body.text !== "string") {
    return null;
  }

  const text = body.text.trim();
  return text.length > 0 && text.length <= eventAnnouncementMaxLength ? text : null;
}

export const profileAnnouncementMaxLength = 2000;

export function parseProfileAnnouncement(body: unknown): string | null {
  if (!body || typeof body !== "object" || !("text" in body) ||
    Object.keys(body).length !== 1 || typeof body.text !== "string") {
    return null;
  }

  const text = body.text.trim();
  return text.length > 0 && text.length <= profileAnnouncementMaxLength ? text : null;
}

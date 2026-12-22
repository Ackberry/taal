/**
 * Who can read an event's synced tracklist and Spotify playlist link besides the owner.
 * `selected` shares with chosen confirmed guests only. `confirmed` shares with every guest whose RSVP is
 * confirmed when they read it, including guests promoted later.
 */
export type TracklistSharingMode = "private" | "selected" | "confirmed";

export type TracklistSharingChange = { mode: TracklistSharingMode; participantIds: string[] };

/** The most guests the owner can select at once. */
export const maxSelectedTracklistGuests = 500;

const modes = new Set<string>(["private", "selected", "confirmed"]);
const participantIdPattern = /^[a-f0-9]{64}$/;

/**
 * Reads `{ mode, participantIds? }`. `participantIds` lists unique confirmed participant IDs and is
 * required, with at least one entry, only for `selected`. Other modes must omit it or send an empty list.
 */
export function parseTracklistSharingChange(body: unknown): TracklistSharingChange | null {
  if (!body || typeof body !== "object" || Array.isArray(body)) return null;
  if (Object.keys(body).some((key) => key !== "mode" && key !== "participantIds")) return null;

  const { mode, participantIds = [] } = body as Record<string, unknown>;
  if (typeof mode !== "string" || !modes.has(mode)) return null;
  if (!Array.isArray(participantIds) || participantIds.length > maxSelectedTracklistGuests ||
    participantIds.some((id) => typeof id !== "string" || !participantIdPattern.test(id)) ||
    new Set(participantIds).size !== participantIds.length) {
    return null;
  }
  if ((mode === "selected") !== (participantIds.length > 0)) return null;
  return { mode: mode as TracklistSharingMode, participantIds: participantIds as string[] };
}

import { isSpotifyTrackId } from "../spotify/track.ts";
import { validateRequesterName, type RequesterNameProblem } from "./requester-name.ts";

export type SongRequestInput = { trackId: string; name: string };

export type SongRequestInputErrors = { trackId?: "invalid"; name?: RequesterNameProblem };

/** Reads `{ trackId, name }`. Other fields, including client-supplied track details, are rejected. */
export function parseSongRequestInput(input: unknown): SongRequestInput | { fields: SongRequestInputErrors } | null {
  if (!input || typeof input !== "object" || Array.isArray(input)) return null;
  if (Object.keys(input).some((key) => key !== "trackId" && key !== "name")) return null;

  const { trackId, name } = input as { trackId?: unknown; name?: unknown };
  const fields: SongRequestInputErrors = {};
  if (!isSpotifyTrackId(trackId)) fields.trackId = "invalid";
  const requester = validateRequesterName(name);
  if (requester.status !== "valid") fields.name = requester.status;
  if (fields.trackId || requester.status !== "valid") return { fields };
  return { trackId: trackId as string, name: requester.name };
}

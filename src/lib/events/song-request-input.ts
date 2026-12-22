import "server-only";

import { isSpotifyTrackId } from "../spotify/track.ts";
import { isScreenedRequesterName } from "./requester-name-screening.ts";
import { validateRequesterName, type RequesterNameProblem } from "./requester-name.ts";

export type SongRequestInput = { trackId: string; name: string };

export type SongRequestInputErrors = { trackId?: "invalid"; name?: RequesterNameProblem };

/**
 * Reads `{ trackId, name }`. Other fields, including client-supplied track details, are rejected.
 * A name that passes the shared checks is then screened for slurs and reported as `flagged`.
 */
export function parseSongRequestInput(input: unknown): SongRequestInput | { fields: SongRequestInputErrors } | null {
  if (!input || typeof input !== "object" || Array.isArray(input)) return null;
  if (Object.keys(input).some((key) => key !== "trackId" && key !== "name")) return null;

  const { trackId, name } = input as { trackId?: unknown; name?: unknown };
  const fields: SongRequestInputErrors = {};
  if (!isSpotifyTrackId(trackId)) fields.trackId = "invalid";
  const requester = validateRequesterName(name);
  if (requester.status !== "valid") fields.name = requester.status;
  else if (isScreenedRequesterName(requester.name)) fields.name = "flagged";
  if (fields.trackId || fields.name || requester.status !== "valid") return { fields };
  return { trackId: trackId as string, name: requester.name };
}

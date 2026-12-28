import type { Timestamp } from "firebase-admin/firestore";
import type { SpotifyTrack } from "../spotify/track.ts";
import type { EventRecord } from "./event-record.ts";

/**
 * Song requests one guest can have for an event. Deleting them all fits easily in the transaction that ends
 * the guest's attendance.
 */
export const songRequestGuestLimit = 200;

/**
 * A guest's request for one track, stored at `events/{eventId}/songRequests/{participantId}_{trackId}`.
 * The ID admits one request per verified account and track. Counting documents per `trackId` gives the
 * number of distinct accounts that requested a track, and `participantId` finds a guest's requests.
 */
export type SongRequestRecord = {
  uid: string;
  /** The requester's event participant ID (`eventAccountKey(uid)`). */
  participantId: string;
  trackId: string;
  /**
   * The ID the guest asked for, stored only when Spotify relinked it to `trackId`. Counting uses it to
   * match the original track on the playlist. Requests saved before this field existed don't have it.
   */
  requestedTrackId?: string;
  /** Display details from Taal's own Spotify lookup at submission. */
  track: SpotifyTrack;
  /** The guest's first name or nickname. Only the event owner can read it. */
  name: string;
  createdAt: Timestamp;
};

export function songRequestId(participantId: string, trackId: string): string {
  return `${participantId}_${trackId}`;
}

/**
 * Whether the event accepts new song requests at `now` (milliseconds since the epoch, read from the
 * server's clock). Requests are open by default. The owner's manual close (`songRequestsClosedAt`) closes
 * them until reopened, and a scheduled closing time (`songRequestsCloseAt`) closes them from that instant
 * on. Every check of request availability goes through this function.
 */
export function songRequestsOpen(event: EventRecord, now: number): boolean {
  if (event.songRequestsClosedAt) return false;
  const closeAt = event.songRequestsCloseAt;
  return !closeAt || now < closeAt.toMillis();
}

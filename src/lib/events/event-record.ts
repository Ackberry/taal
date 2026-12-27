import type { DocumentSnapshot, Timestamp } from "firebase-admin/firestore";
import { privateDetailKeys, type PrivateEventDetails } from "./event-details-input.ts";

export type EventRecord = {
  ownerUid: string;
  name: string;
  startAt: Timestamp | null;
  listed?: boolean;
  /** Permanently ends access and activity for this event. Legacy records have no timestamp. */
  closedAt?: Timestamp;
  featuredArtists?: string[];
  capacity?: number | null;
  rsvpSequence?: number;
  creationFingerprint?: string;
  privateDetails?: PrivateEventDetails;
  mediaCount?: number;
  spotifyPlaylist?: { id: string; name: string; accountId: string };
  spotifyPlaylistLinkId?: string;
  spotifyTracklist?: { revision: string; partCount: number };
  /** Reserves Spotify playlist creation for one approval at a time (#83). See `HostSongRequestApproval`. */
  spotifyPlaylistCreation?: SpotifyPlaylistCreation;
  /** Reserves adding tracks to the linked playlist for one approval at a time (#84). */
  spotifyPlaylistAdd?: SpotifyPlaylistAdd;
  /** Set when the host closes song requests (#78). Absent or null means requests are open. */
  songRequestsClosedAt?: Timestamp | null;
  /** The owner's scheduled closing time (#79). Requests close at this time unless it is cleared first. */
  songRequestsCloseAt?: Timestamp | null;
};

/**
 * `unconfirmed` marks a reservation kept after an add Taal couldn't confirm, so a retry can't read the playlist
 * before that add lands and add the songs again.
 */
export type SpotifyPlaylistAdd = { attemptId: string; expiresAt: Timestamp; unconfirmed?: true };

export type SpotifyPlaylistCreation = {
  /** The attempt that holds the reservation, or that held it last. */
  attemptId: string;
  /** The Spotify account the attempt creates in. Unresolved attempts only apply to this account. */
  accountId: string;
  /** True while an approval holds the reservation and may be calling Spotify. */
  active: boolean;
  expiresAt: Timestamp;
  /** Earlier attempts that may have created a playlist Taal never saved. Each has a description marker. */
  unresolvedAttemptIds: string[];
};

/** Read through the operation's transaction so closure also invalidates concurrent writes. */
export function openEventFromSnapshot(snapshot: DocumentSnapshot): EventRecord | undefined {
  const event = snapshot.data() as EventRecord | undefined;
  return event?.closedAt ? undefined : event;
}

export function selectPrivateEventDetails(event: EventRecord): PrivateEventDetails {
  const details: PrivateEventDetails = {};
  for (const key of privateDetailKeys) {
    const value = event.privateDetails?.[key];
    if (typeof value === "string" && value) details[key] = value;
  }
  return details;
}

export const eventIdPattern = /^[a-z0-9]+(?:-[a-z0-9]+)*$/;

export function isEventId(value: string): boolean {
  return value.length <= 80 && eventIdPattern.test(value);
}

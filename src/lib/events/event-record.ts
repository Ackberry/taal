import type { Timestamp } from "firebase-admin/firestore";
import { privateDetailKeys, type PrivateEventDetails } from "./event-details-input.ts";

export type EventRecord = {
  ownerUid: string;
  name: string;
  startAt: Timestamp | null;
  listed?: boolean;
  featuredArtists?: string[];
  capacity?: number | null;
  rsvpSequence?: number;
  creationFingerprint?: string;
  privateDetails?: PrivateEventDetails;
  mediaCount?: number;
  spotifyPlaylist?: { id: string; name: string; accountId: string };
  spotifyPlaylistLinkId?: string;
  spotifyTracklist?: { revision: string; partCount: number };
  /** Set when the host closes song requests (#78). Absent or null means requests are open. */
  songRequestsClosedAt?: Timestamp | null;
  /** The owner's scheduled closing time (#79). Requests close at this time unless it is cleared first. */
  songRequestsCloseAt?: Timestamp | null;
};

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

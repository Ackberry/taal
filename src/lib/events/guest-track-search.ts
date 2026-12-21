import "server-only";

import { getFirestore, Timestamp } from "firebase-admin/firestore";
import { getFirebaseAdminApp } from "../firebase/admin.ts";
import { runFirestoreWriteTransaction } from "../firebase/firestore-transaction.ts";
import { SpotifyCatalogError, spotifyAppTokens, type SpotifyAppTokens } from "../spotify/app-token.ts";
import type { SpotifyAppCredentials } from "../spotify/client.ts";
import { searchSpotifyTracks } from "../spotify/search.ts";
import type { SpotifyTrack } from "../spotify/track.ts";
import { eventAccountKey, isActiveEventGuest, type EventParticipant } from "./event-participant.ts";
import { isEventId, type EventRecord } from "./event-record.ts";

const searchLimit = 30;
const searchWindowMs = 60 * 1_000;

type SearchWindow = { count: number; resetsAt: Timestamp };

export type GuestTrackSearchResult =
  | { status: "found"; tracks: SpotifyTrack[] }
  | { status: "event_unavailable" }
  | { status: "confirmed_rsvp_required" }
  | { status: "rate_limited"; retryAfter: number };

type SearchAccess = Exclude<GuestTrackSearchResult, { status: "found" }> | { status: "allowed" };

/**
 * Searches Spotify on behalf of an event's confirmed guest. Membership, RSVP status, and the per-guest
 * search budget are checked in Firestore before Taal contacts Spotify with its own app credentials.
 */
export class GuestTrackSearch {
  private readonly credentials;
  private readonly db;
  private readonly tokens;
  private readonly send;

  constructor(
    credentials: SpotifyAppCredentials | null,
    db = getFirestore(getFirebaseAdminApp()),
    tokens: SpotifyAppTokens = spotifyAppTokens,
    send: typeof fetch = fetch,
  ) {
    this.credentials = credentials;
    this.db = db;
    this.tokens = tokens;
    this.send = send;
  }

  async search(eventId: string, uid: string, query: string): Promise<GuestTrackSearchResult> {
    const access = await this.authorize(eventId, uid);
    if (access.status !== "allowed") return access;
    if (!this.credentials) throw new SpotifyCatalogError();

    const tracks = await searchSpotifyTracks(this.credentials, query, this.tokens, this.send);
    return { status: "found", tracks };
  }

  private async authorize(eventId: string, uid: string): Promise<SearchAccess> {
    if (!isEventId(eventId)) return { status: "event_unavailable" };

    const eventRef = this.db.collection("events").doc(eventId);
    const accountKey = eventAccountKey(uid);
    const guestRef = eventRef.collection("participants").doc(accountKey);
    const windowRef = eventRef.collection("trackSearchAttempts").doc(accountKey);

    return runFirestoreWriteTransaction(this.db, async (transaction): Promise<SearchAccess> => {
      const [eventSnapshot, guestSnapshot, windowSnapshot] = await transaction.getAll(eventRef, guestRef, windowRef);
      const event = eventSnapshot.data() as EventRecord | undefined;
      const guest = guestSnapshot.data() as EventParticipant | undefined;
      if (!event) return { status: "event_unavailable" };
      // Song requests come from confirmed guests; the host curates the playlist in Spotify instead.
      if (event.ownerUid === uid) return { status: "confirmed_rsvp_required" };
      if (!isActiveEventGuest(guest)) return { status: "event_unavailable" };
      if (guest.rsvpStatus !== "confirmed") return { status: "confirmed_rsvp_required" };

      const now = Date.now();
      const previous = windowSnapshot.data() as SearchWindow | undefined;
      const window = previous && previous.resetsAt.toMillis() > now
        ? previous
        : { count: 0, resetsAt: Timestamp.fromMillis(now + searchWindowMs) };
      if (window.count >= searchLimit) {
        return { status: "rate_limited", retryAfter: Math.max(1, Math.ceil((window.resetsAt.toMillis() - now) / 1_000)) };
      }
      transaction.set(windowRef, { count: window.count + 1, resetsAt: window.resetsAt });
      return { status: "allowed" };
    });
  }
}

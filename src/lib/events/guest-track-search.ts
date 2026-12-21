import "server-only";

import { getFirestore } from "firebase-admin/firestore";
import { getFirebaseAdminApp } from "../firebase/admin.ts";
import { SpotifyCatalogError, spotifyAppTokens, type SpotifyAppTokens } from "../spotify/app-token.ts";
import type { SpotifyAppCredentials } from "../spotify/client.ts";
import { searchSpotifyTracks } from "../spotify/search.ts";
import type { SpotifyTrack } from "../spotify/track.ts";
import { GuestTrackAccess, type GuestTrackAccessDenied } from "./guest-track-access.ts";

export type GuestTrackSearchResult = { status: "found"; tracks: SpotifyTrack[] } | GuestTrackAccessDenied;

/**
 * Searches Spotify on behalf of an event's confirmed guest. `GuestTrackAccess` checks membership, RSVP
 * status, and the per-guest budget before Taal contacts Spotify with its own app credentials.
 */
export class GuestTrackSearch {
  private readonly credentials;
  private readonly access;
  private readonly tokens;
  private readonly send;

  constructor(
    credentials: SpotifyAppCredentials | null,
    db = getFirestore(getFirebaseAdminApp()),
    tokens: SpotifyAppTokens = spotifyAppTokens,
    send: typeof fetch = fetch,
  ) {
    this.credentials = credentials;
    this.access = new GuestTrackAccess(db);
    this.tokens = tokens;
    this.send = send;
  }

  async search(eventId: string, uid: string, query: string): Promise<GuestTrackSearchResult> {
    const access = await this.access.authorize(eventId, uid);
    if (access.status !== "allowed") return access;
    if (!this.credentials) throw new SpotifyCatalogError();

    const tracks = await searchSpotifyTracks(this.credentials, query, this.tokens, this.send);
    return { status: "found", tracks };
  }
}

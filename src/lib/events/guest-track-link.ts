import "server-only";

import { getFirestore } from "firebase-admin/firestore";
import { getFirebaseAdminApp } from "../firebase/admin.ts";
import { SpotifyCatalogError, spotifyAppTokens, type SpotifyAppTokens } from "../spotify/app-token.ts";
import type { SpotifyAppCredentials } from "../spotify/client.ts";
import { isSpotifyTrackId, type SpotifyTrack } from "../spotify/track.ts";
import { getSpotifyTrack } from "../spotify/track-lookup.ts";
import { GuestTrackAccess, type GuestTrackAccessDenied } from "./guest-track-access.ts";

export type GuestTrackLinkResult =
  | { status: "found"; track: SpotifyTrack }
  | { status: "track_unavailable" }
  | GuestTrackAccessDenied;

/**
 * Resolves a track ID read from a pasted Spotify link for an event's confirmed guest. Access and the
 * shared lookup budget are checked by `GuestTrackAccess` before Taal asks Spotify for the track.
 */
export class GuestTrackLink {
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

  async resolve(eventId: string, uid: string, trackId: string): Promise<GuestTrackLinkResult> {
    const access = await this.access.authorize(eventId, uid);
    if (access.status !== "allowed") return access;
    if (!isSpotifyTrackId(trackId)) return { status: "track_unavailable" };
    if (!this.credentials) throw new SpotifyCatalogError();

    const track = await getSpotifyTrack(this.credentials, trackId, this.tokens, this.send);
    return track ? { status: "found", track } : { status: "track_unavailable" };
  }
}

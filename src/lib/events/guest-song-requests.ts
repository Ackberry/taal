import "server-only";

import { getFirestore, Timestamp, type DocumentReference, type Firestore } from "firebase-admin/firestore";
import { getFirebaseAdminApp } from "../firebase/admin.ts";
import { runFirestoreWriteTransaction } from "../firebase/firestore-transaction.ts";
import { SpotifyCatalogError, spotifyAppTokens, type SpotifyAppTokens } from "../spotify/app-token.ts";
import type { SpotifyAppCredentials } from "../spotify/client.ts";
import type { SpotifyTrack } from "../spotify/track.ts";
import { getSpotifyTrack } from "../spotify/track-lookup.ts";
import { eventAccountKey, type EventParticipant } from "./event-participant.ts";
import type { EventRecord } from "./event-record.ts";
import { checkConfirmedGuest, GuestTrackAccess, type GuestTrackAccessDenied } from "./guest-track-access.ts";
import type { SongRequestInput } from "./song-request-input.ts";
import { songRequestId, songRequestsOpen, type SongRequestRecord } from "./song-request-record.ts";

/** What the requesting guest gets back: their own request, never other guests' names. */
export type GuestSongRequest = { track: SpotifyTrack; name: string; createdAt: string };

export type GuestSongRequestResult =
  | { status: "created" | "existing"; request: GuestSongRequest }
  | { status: "track_unavailable" }
  | { status: "song_requests_closed" }
  | GuestTrackAccessDenied;

type NewSongRequest = Omit<SongRequestRecord, "createdAt">;

function toGuestRequest({ track, name, createdAt }: SongRequestRecord): GuestSongRequest {
  return { track, name, createdAt: createdAt.toDate().toISOString() };
}

/**
 * Records a confirmed guest's song request. Access and the shared lookup budget are checked before
 * Taal looks up the track on Spotify, and access and request availability are checked again in the
 * transaction that stores it, so a page opened before a cancellation, removal, or close cannot submit.
 */
export class GuestSongRequests {
  private readonly db;
  private readonly credentials;
  private readonly access;
  private readonly tokens;
  private readonly send;

  constructor(
    credentials: SpotifyAppCredentials | null,
    db: Firestore = getFirestore(getFirebaseAdminApp()),
    tokens: SpotifyAppTokens = spotifyAppTokens,
    send: typeof fetch = fetch,
  ) {
    this.db = db;
    this.credentials = credentials;
    this.access = new GuestTrackAccess(db);
    this.tokens = tokens;
    this.send = send;
  }

  async submit(eventId: string, uid: string, { trackId, name }: SongRequestInput): Promise<GuestSongRequestResult> {
    // Validates the event ID, checks membership, and counts this lookup against the shared budget.
    const access = await this.access.authorize(eventId, uid);
    if (access.status !== "allowed") return access;

    const eventRef = this.db.collection("events").doc(eventId);
    const participantId = eventAccountKey(uid);
    const requests = eventRef.collection("songRequests");

    // A repeated request is answered from Firestore without another Spotify lookup.
    const existing = await this.record(eventRef, uid, requests.doc(songRequestId(participantId, trackId)));
    if (existing.status !== "missing") return existing;

    if (!this.credentials) throw new SpotifyCatalogError();
    const track = await getSpotifyTrack(this.credentials, trackId, this.tokens, this.send);
    if (!track) return { status: "track_unavailable" };

    // Spotify can relink a track to a playable copy, so key the request by the ID it returned.
    const requestRef = requests.doc(songRequestId(participantId, track.id));
    return this.record(eventRef, uid, requestRef, { uid, participantId, trackId: track.id, track, name });
  }

  /**
   * Rechecks access and availability, then returns the account's existing request for the track or,
   * given `request`, creates it. Without `request`, a missing record returns `missing`.
   */
  private record(eventRef: DocumentReference, uid: string, requestRef: DocumentReference):
    Promise<GuestSongRequestResult | { status: "missing" }>;
  private record(
    eventRef: DocumentReference, uid: string, requestRef: DocumentReference, request: NewSongRequest,
  ): Promise<GuestSongRequestResult>;
  private record(
    eventRef: DocumentReference,
    uid: string,
    requestRef: DocumentReference,
    request?: NewSongRequest,
  ): Promise<GuestSongRequestResult | { status: "missing" }> {
    const guestRef = eventRef.collection("participants").doc(eventAccountKey(uid));
    return runFirestoreWriteTransaction(this.db, async (transaction) => {
      const [eventSnapshot, guestSnapshot, requestSnapshot] = await transaction.getAll(eventRef, guestRef, requestRef);
      const event = eventSnapshot.data() as EventRecord | undefined;
      const denied = checkConfirmedGuest(event, guestSnapshot.data() as EventParticipant | undefined, uid);
      if (denied || !event) return denied ?? { status: "event_unavailable" as const };

      const saved = requestSnapshot.data() as SongRequestRecord | undefined;
      // A request accepted earlier stays accepted, so repeating it succeeds even after requests close.
      if (saved) return { status: "existing" as const, request: toGuestRequest(saved) };
      if (!songRequestsOpen(event)) return { status: "song_requests_closed" as const };
      if (!request) return { status: "missing" as const };

      const record: SongRequestRecord = { ...request, createdAt: Timestamp.now() };
      transaction.create(requestRef, record);
      return { status: "created" as const, request: toGuestRequest(record) };
    });
  }
}

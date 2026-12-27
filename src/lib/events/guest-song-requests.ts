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
import { checkSongRequestBurst, songRequestBurstKey, type SongRequestBurst } from "./song-request-burst.ts";
import type { SongRequestInput } from "./song-request-input.ts";
import { songRequestGuestLimit, songRequestId, songRequestsOpen, type SongRequestRecord } from "./song-request-record.ts";

/** What the requesting guest gets back: their own request, never other guests' names. */
export type GuestSongRequest = { track: SpotifyTrack; name: string; createdAt: string };

export type GuestSongRequestResult =
  | { status: "created" | "existing"; request: GuestSongRequest }
  | { status: "track_unavailable" }
  | { status: "song_requests_closed" }
  | { status: "guest_limit_reached" }
  | { status: "burst_limited"; retryAfter: number }
  | GuestTrackAccessDenied;

type NewSongRequest = Omit<SongRequestRecord, "createdAt">;

type RecordTarget = {
  eventRef: DocumentReference;
  uid: string;
  requestRef: DocumentReference;
  burstRef: DocumentReference;
};

function toGuestRequest({ track, name, createdAt }: SongRequestRecord): GuestSongRequest {
  return { track, name, createdAt: createdAt.toDate().toISOString() };
}

/**
 * Records a confirmed guest's song request. Access and the shared lookup budget are checked before
 * Taal looks up the track on Spotify, and access and request availability are checked again in the
 * transaction that stores it, so a page opened before a cancellation, removal, or close cannot submit.
 * The same transaction counts each new request against the sending browser's burst limit.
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

  /** `sessionKey` identifies the sending browser's Taal session for the per-browser burst limit. */
  async submit(
    eventId: string,
    { uid, sessionKey }: { uid: string; sessionKey: string },
    { trackId, name }: SongRequestInput,
  ): Promise<GuestSongRequestResult> {
    // Validates the event ID, checks membership, and counts this lookup against the shared budget.
    const access = await this.access.authorize(eventId, uid);
    if (access.status !== "allowed") return access;

    const eventRef = this.db.collection("events").doc(eventId);
    const participantId = eventAccountKey(uid);
    const requests = eventRef.collection("songRequests");
    const burstRef = eventRef.collection("songRequestBursts").doc(songRequestBurstKey(sessionKey));
    const target = { eventRef, uid, burstRef };

    // A repeated request is answered from Firestore without another Spotify lookup, and a browser
    // over its burst limit is refused before one.
    const existing = await this.record({ ...target, requestRef: requests.doc(songRequestId(participantId, trackId)) });
    if (existing.status !== "missing") return existing;

    if (!this.credentials) throw new SpotifyCatalogError();
    const track = await getSpotifyTrack(this.credentials, trackId, this.tokens, this.send);
    if (!track) return { status: "track_unavailable" };

    // Spotify can relink a track to a playable copy, so key the request by the ID it returned.
    const requestRef = requests.doc(songRequestId(participantId, track.id));
    const relinked = track.id !== trackId && { requestedTrackId: trackId };
    // Counted outside the transaction, where reading every request would make guests' simultaneous submissions
    // block each other. Requests sent at the same moment can pass the limit slightly, which is harmless.
    const total = await requests.where("participantId", "==", participantId).count().get();
    return this.record(
      { ...target, requestRef },
      { uid, participantId, trackId: track.id, ...relinked, track, name },
      total.data().count >= songRequestGuestLimit,
    );
  }

  /**
   * Rechecks access and availability, then returns the account's existing request for the track or,
   * given `request`, creates it and counts it against the browser's burst limit. Without `request`,
   * a missing record returns `missing` unless the browser is already at its limit. `atGuestLimit` refuses a
   * new request but still returns an existing one.
   */
  private record(target: RecordTarget): Promise<GuestSongRequestResult | { status: "missing" }>;
  private record(target: RecordTarget, request: NewSongRequest, atGuestLimit: boolean): Promise<GuestSongRequestResult>;
  private record(
    { eventRef, uid, requestRef, burstRef }: RecordTarget,
    request?: NewSongRequest,
    atGuestLimit = false,
  ): Promise<GuestSongRequestResult | { status: "missing" }> {
    const guestRef = eventRef.collection("participants").doc(eventAccountKey(uid));
    return runFirestoreWriteTransaction(this.db, async (transaction) => {
      const [eventSnapshot, guestSnapshot, requestSnapshot, burstSnapshot] =
        await transaction.getAll(eventRef, guestRef, requestRef, burstRef);
      const event = eventSnapshot.data() as EventRecord | undefined;
      const denied = checkConfirmedGuest(event, guestSnapshot.data() as EventParticipant | undefined, uid);
      if (denied || !event) return denied ?? { status: "event_unavailable" as const };

      const saved = requestSnapshot.data() as SongRequestRecord | undefined;
      // A request accepted earlier stays accepted, so repeating it succeeds even after requests close.
      if (saved) return { status: "existing" as const, request: toGuestRequest(saved) };
      // Server time inside the write transaction, so a page opened before the deadline can't submit after it.
      if (!songRequestsOpen(event, Date.now())) return { status: "song_requests_closed" as const };
      const burst = checkSongRequestBurst(burstSnapshot.data() as SongRequestBurst | undefined, Date.now());
      if (burst.status === "limited") return { status: "burst_limited" as const, retryAfter: burst.retryAfter };
      if (!request) return { status: "missing" as const };
      if (atGuestLimit) return { status: "guest_limit_reached" as const };

      const record: SongRequestRecord = { ...request, createdAt: Timestamp.now() };
      transaction.create(requestRef, record);
      transaction.set(burstRef, burst.next);
      return { status: "created" as const, request: toGuestRequest(record) };
    });
  }
}

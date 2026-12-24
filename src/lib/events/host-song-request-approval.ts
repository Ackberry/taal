import "server-only";

import { randomUUID } from "node:crypto";
import { FieldValue, getFirestore, Timestamp, type DocumentReference, type Transaction } from "firebase-admin/firestore";
import type { VerifiedSession } from "../auth/session.ts";
import { getFirebaseAdminApp } from "../firebase/admin.ts";
import { runFirestoreWriteTransaction } from "../firebase/firestore-transaction.ts";
import { SpotifyPlaylistError, type SpotifyConfig } from "../spotify/client.ts";
import { SpotifyConnections, type SpotifyPlaylistAccess } from "../spotify/connections.ts";
import {
  createOwnedSpotifyPlaylist,
  findOwnedSpotifyPlaylistByMarker,
  SpotifyPlaylistCreationUncertain,
  type PlaylistSummary,
} from "../spotify/playlists.ts";
import { isSpotifyTrackId } from "../spotify/track.ts";
import { isEventId, type EventRecord, type SpotifyPlaylistCreation } from "./event-record.ts";
import { encodeTracklist, readTracklistParts, replaceTracklistParts } from "./event-tracklist.ts";
import { EventPlaylistUnavailable } from "./host-event-playlist.ts";

/** The most tracks one approval can select. Spotify adds at most 100 items per request. */
export const approvalTrackLimit = 100;

/**
 * How long one approval may hold the creation reservation before another approval can take over. While it is
 * held, an attempt makes at most five Spotify requests with 10-second timeouts, so 50 seconds plus the save.
 * The rest is margin: a takeover during a running attempt could create a second playlist.
 */
export const playlistCreationReservationMs = 120_000;

/** Unresolved attempts kept for recovery. Older ones are dropped, so a retry can no longer find their playlists. */
const unresolvedAttemptLimit = 5;

/** A linked playlist exists, but its tracklist was never synced, so Taal can't tell which tracks are pending. */
export class EventTracklistSyncRequired extends Error {}

/** At least one selected track has no request for this event, or is already on the linked playlist. */
export class SongRequestsNotPending extends Error {}

/** Another approval is creating the event playlist. `retryAfter` is in seconds. */
export class PlaylistCreationInProgress extends Error {
  readonly retryAfter: number;

  constructor(retryAfter: number) {
    super("playlist_creation_in_progress");
    this.retryAfter = retryAfter;
  }
}

export type SongRequestApprovalResult = {
  playlist: PlaylistSummary;
  /** True when this approval created the playlist (or recovered one an earlier attempt created). */
  created: boolean;
};

/** Validates the selected track IDs: a non-empty list of distinct Spotify track IDs within the limit. */
export function parseApprovalTrackIds(value: unknown): string[] | null {
  if (!Array.isArray(value) || value.length === 0 || value.length > approvalTrackLimit ||
      !value.every(isSpotifyTrackId) || new Set(value).size !== value.length) {
    return null;
  }
  return value;
}

/** Marker written to the playlist description so a retry can recognize an attempt's playlist. */
export function playlistAttemptMarker(attemptId: string) {
  return `Ref ${attemptId}`;
}

function retryAfterSeconds(creation: SpotifyPlaylistCreation) {
  return Math.max(1, Math.ceil((creation.expiresAt.toMillis() - Date.now()) / 1_000));
}

/**
 * The owner's approval of selected pending song requests.
 *
 * For now an approval only makes sure the event has a linked Spotify playlist: when none is linked, it creates
 * a private playlist named after the event in the owner's connected account and links it with an empty synced
 * tracklist. It does not add tracks to Spotify or change the requests, which stay pending (#84 adds them).
 *
 * Spotify calls can't run inside Firestore transactions, so creation uses a reservation on the event:
 * reserve in a transaction, call Spotify, then save the link in a transaction that rechecks the reservation.
 * Spotify has no idempotency key for playlist creation. Each attempt writes a marker into the playlist
 * description. When an attempt's outcome is unknown (a timeout, a server error, or a process that stopped
 * while holding the reservation), later attempts look for its marker before creating another playlist.
 */
export class HostSongRequestApproval {
  private readonly config;
  private readonly db;
  private readonly send;
  private readonly connections;

  constructor(config: SpotifyConfig | null, db = getFirestore(getFirebaseAdminApp()), send = fetch) {
    this.config = config;
    this.db = db;
    this.send = send;
    this.connections = new SpotifyConnections(db);
  }

  private eventRef(eventId: string) {
    if (!isEventId(eventId)) throw new EventPlaylistUnavailable();
    return this.db.collection("events").doc(eventId);
  }

  // Matches playlist linking: the owner needs a live session and current host approval.
  private async requireOwnedEvent(transaction: Transaction, ref: DocumentReference, session: VerifiedSession) {
    const event = (await transaction.get(ref)).data() as EventRecord | undefined;
    if (event?.ownerUid !== session.uid) throw new EventPlaylistUnavailable();
    await this.connections.requireHost(transaction, session);
    return event;
  }

  /** Every selected track must have a request for this event and must not be on the linked playlist. */
  private async requirePending(transaction: Transaction, ref: DocumentReference, event: EventRecord, trackIds: string[]) {
    if (event.spotifyPlaylist && !event.spotifyTracklist) throw new EventTracklistSyncRequired();
    const tracklist = event.spotifyPlaylist ? await readTracklistParts(transaction, ref, event.spotifyTracklist) : null;
    const linked = new Set(tracklist?.map(({ id }) => id));
    if (trackIds.some((id) => linked.has(id))) throw new SongRequestsNotPending();

    const requested = new Set<string>();
    // Firestore allows up to 30 values in one `in` filter.
    for (let start = 0; start < trackIds.length; start += 30) {
      const chunk = trackIds.slice(start, start + 30);
      const snapshot = await transaction.get(
        ref.collection("songRequests").where("trackId", "in", chunk).select("trackId"),
      );
      for (const doc of snapshot.docs) requested.add(doc.get("trackId"));
    }
    if (requested.size !== trackIds.length) throw new SongRequestsNotPending();
  }

  private getPlaylistAccess(session: VerifiedSession) {
    if (!this.config) throw new SpotifyPlaylistError("spotify_unavailable");
    return this.connections.getPlaylistAccess(session, this.config, this.send);
  }

  async approve(eventId: string, session: VerifiedSession, trackIds: string[]): Promise<SongRequestApprovalResult> {
    const ref = this.eventRef(eventId);
    const linked = await this.db.runTransaction(async (transaction) => {
      const event = await this.requireOwnedEvent(transaction, ref, session);
      await this.requirePending(transaction, ref, event, trackIds);
      return event.spotifyPlaylist ?? null;
    }, { readOnly: true });
    // An existing selection, chosen by the owner or created earlier, is kept.
    if (linked) return { playlist: { id: linked.id, name: linked.name }, created: false };

    const access = await this.getPlaylistAccess(session);
    const attemptId = randomUUID();
    const reserved = await this.reserve(ref, session, trackIds, access, attemptId);
    if ("linked" in reserved) return { playlist: reserved.linked, created: false };

    let playlist: PlaylistSummary;
    let recovered: PlaylistSummary | null;
    try {
      const markers = reserved.unresolvedAttemptIds.map(playlistAttemptMarker);
      recovered = await findOwnedSpotifyPlaylistByMarker(access, markers, this.send);
      playlist = recovered ?? await createOwnedSpotifyPlaylist(access, {
        name: reserved.eventName,
        description: `Song requests from Taal. ${playlistAttemptMarker(attemptId)}`,
      }, this.send);
    } catch (error) {
      await this.release(ref, attemptId, error instanceof SpotifyPlaylistCreationUncertain);
      throw error;
    }

    try {
      return await this.saveCreated(ref, session, access, attemptId, playlist);
    } catch (error) {
      // The playlist exists in Spotify. Keep the attempt that created it so a retry in the same account links it.
      // A recovered playlist carries an earlier marker, which is already kept.
      await this.release(ref, attemptId, !recovered);
      throw error;
    }
  }

  private reserve(
    ref: DocumentReference,
    session: VerifiedSession,
    trackIds: string[],
    access: SpotifyPlaylistAccess,
    attemptId: string,
  ): Promise<{ linked: PlaylistSummary } | { eventName: string; unresolvedAttemptIds: string[] }> {
    return runFirestoreWriteTransaction(this.db, async (transaction) => {
      const event = await this.requireOwnedEvent(transaction, ref, session);
      await this.connections.assertPlaylistAccessCurrent(transaction, session.uid, access);
      await this.requirePending(transaction, ref, event, trackIds);
      if (event.spotifyPlaylist) {
        return { linked: { id: event.spotifyPlaylist.id, name: event.spotifyPlaylist.name } };
      }

      const current = event.spotifyPlaylistCreation;
      if (current?.active && current.expiresAt.toMillis() > Date.now()) {
        throw new PlaylistCreationInProgress(retryAfterSeconds(current));
      }
      // An attempt that expired while active may have created a playlist before its process stopped.
      const unresolvedAttemptIds = current?.accountId === access.accountId
        ? [...current.unresolvedAttemptIds, ...(current.active ? [current.attemptId] : [])].slice(-unresolvedAttemptLimit)
        : [];
      const creation: SpotifyPlaylistCreation = {
        attemptId,
        accountId: access.accountId,
        active: true,
        expiresAt: Timestamp.fromMillis(Date.now() + playlistCreationReservationMs),
        unresolvedAttemptIds,
      };
      transaction.update(ref, { spotifyPlaylistCreation: creation });
      return { eventName: event.name, unresolvedAttemptIds };
    });
  }

  private saveCreated(
    ref: DocumentReference,
    session: VerifiedSession,
    access: SpotifyPlaylistAccess,
    attemptId: string,
    playlist: PlaylistSummary,
  ): Promise<SongRequestApprovalResult> {
    const auditRef = ref.collection("auditEntries").doc();
    const parts = encodeTracklist([]);
    return runFirestoreWriteTransaction(this.db, async (transaction) => {
      const event = await this.requireOwnedEvent(transaction, ref, session);
      const ours = event.spotifyPlaylistCreation?.attemptId === attemptId;
      if (event.spotifyPlaylist) {
        // The owner linked a playlist while this one was being created. Theirs wins.
        if (ours) transaction.update(ref, { spotifyPlaylistCreation: FieldValue.delete() });
        return { playlist: { id: event.spotifyPlaylist.id, name: event.spotifyPlaylist.name }, created: false };
      }
      if (!ours) {
        // A later approval took over the expired reservation. It lists this attempt for recovery.
        throw new PlaylistCreationInProgress(1);
      }
      await this.connections.assertPlaylistAccessCurrent(transaction, session.uid, access);

      // Save the link with an empty synced tracklist so the review queue stays readable.
      replaceTracklistParts(transaction, ref, event.spotifyTracklist?.partCount ?? 0, parts);
      transaction.update(ref, {
        spotifyPlaylist: { ...playlist, accountId: access.accountId },
        spotifyPlaylistLinkId: randomUUID(),
        spotifyTracklist: { revision: randomUUID(), partCount: parts.length },
        spotifyPlaylistCreation: FieldValue.delete(),
      });
      transaction.create(auditRef, {
        action: "event_spotify_playlist_created",
        actorUid: session.uid,
        createdAt: FieldValue.serverTimestamp(),
      });
      return { playlist, created: true };
    });
  }

  /** Ends this attempt's reservation so the owner can retry right away. `uncertain` keeps it for recovery. */
  private async release(ref: DocumentReference, attemptId: string, uncertain: boolean) {
    try {
      await runFirestoreWriteTransaction(this.db, async (transaction) => {
        const current = (await transaction.get(ref)).get("spotifyPlaylistCreation") as SpotifyPlaylistCreation | undefined;
        if (current?.attemptId !== attemptId) return;
        const unresolvedAttemptIds = uncertain
          ? [...current.unresolvedAttemptIds, attemptId].slice(-unresolvedAttemptLimit)
          : current.unresolvedAttemptIds;
        transaction.update(ref, {
          spotifyPlaylistCreation: unresolvedAttemptIds.length
            ? { ...current, active: false, expiresAt: Timestamp.now(), unresolvedAttemptIds }
            : FieldValue.delete(),
        });
      });
    } catch {
      // The reservation still expires on its own. Report the original failure.
      console.error("Taal could not release a playlist creation reservation.");
    }
  }
}

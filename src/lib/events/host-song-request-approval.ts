import "server-only";

import { randomUUID } from "node:crypto";
import { FieldValue, getFirestore, Timestamp, type DocumentReference, type Transaction } from "firebase-admin/firestore";
import type { VerifiedSession } from "../auth/session.ts";
import { getFirebaseAdminApp } from "../firebase/admin.ts";
import { runFirestoreWriteTransaction } from "../firebase/firestore-transaction.ts";
import { SpotifyPlaylistError, type SpotifyConfig } from "../spotify/client.ts";
import { SpotifyConnectionError, SpotifyConnections, type SpotifyPlaylistAccess } from "../spotify/connections.ts";
import {
  addSpotifyPlaylistTracks,
  createOwnedSpotifyPlaylist,
  findOwnedSpotifyPlaylistByMarker,
  readOwnedSpotifyPlaylistTracks,
  SpotifyPlaylistAddUncertain,
  spotifyRequestTimeoutMs,
  SpotifyPlaylistCreationUncertain,
  type PlaylistSummary,
  type SpotifyPlaylistTrack,
} from "../spotify/playlists.ts";
import { isSpotifyTrackId } from "../spotify/track.ts";
import { isEventId, openEventFromSnapshot, type EventRecord, type SpotifyPlaylistAdd, type SpotifyPlaylistCreation } from "./event-record.ts";
import { encodeTracklist, readTracklistParts, replaceTracklistParts } from "./event-tracklist.ts";
import { EventPlaylistUnavailable, EventTracklistChanged, HostEventPlaylist } from "./host-event-playlist.ts";
import { groupRequestsBySong, type CountedRequest } from "./track-request-counts.ts";

/** The most tracks one approval can select. Spotify adds at most 100 items per request. */
export const approvalTrackLimit = 100;

/**
 * How long one approval may hold the creation reservation before another approval can take over. While it is
 * held, an attempt makes at most five Spotify requests with 10-second timeouts, so 50 seconds plus the save.
 * The rest is margin: a takeover during a running attempt could create a second playlist.
 */
export const playlistCreationReservationMs = 120_000;

/**
 * How long one approval may hold the add reservation. Its Spotify work is bounded by deadlines measured from
 * before the reservation: the playlist read must finish within `playlistReadBudgetMs`, however many pages it
 * has, and the add request then gets one request timeout. That leaves 30 seconds for saving the tracklist and
 * for clock differences between servers, so a takeover can't happen while the add might still land.
 */
export const playlistAddReservationMs = 120_000;
export const playlistReadBudgetMs = 80_000;

/**
 * How long adds stay held after an add Taal couldn't confirm, counted from the failure. Spotify may still apply
 * a request Taal gave up on, and documents no bound on when. A minute is six request timeouts, long past the
 * delays seen in testing, while a host waits at most that long. An add that lands after the hold can still be
 * duplicated by a retry. If the hold can't be saved, the original reservation still runs at least 30 seconds
 * past the add's deadline.
 */
export const playlistAddUnconfirmedHoldMs = 60_000;

/** Unresolved attempts kept for recovery. Older ones are dropped, so a retry can no longer find their playlists. */
const unresolvedAttemptLimit = 5;

/** A linked playlist exists, but its tracklist was never synced, so Taal can't tell which tracks are pending. */
export class EventTracklistSyncRequired extends Error {}

/** At least one selected track has no request for this event, or is already on the linked playlist. */
export class SongRequestsNotPending extends Error {}

/**
 * Another approval is adding tracks to the event playlist, or an earlier add couldn't be confirmed and is held
 * (`unconfirmed`). `retryAfter` is in seconds.
 */
export class PlaylistAddInProgress extends Error {
  readonly retryAfter: number;
  readonly unconfirmed: boolean;

  constructor(retryAfter: number, unconfirmed = false) {
    super("playlist_add_in_progress");
    this.retryAfter = retryAfter;
    this.unconfirmed = unconfirmed;
  }
}

/**
 * Spotify confirmed the add, but the event's link or saved tracklist changed before Taal saved it, so the
 * newer state was kept. The next sync or approval reads the playlist again.
 */
export class TracklistChangedAfterAdd extends Error {}

/**
 * The host's session ended after Taal sent the add request to Spotify, so the selected songs may already be on
 * the playlist until the host signs in again and checks the list.
 */
export class SessionEndedAfterAdd extends Error {}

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
  /** Selected track IDs Spotify confirmed adding, in the order they were appended. */
  added: string[];
  /**
   * Selected track IDs whose song was already on the playlist, or was added under another selected ID. They gain
   * no copy and keep their counts.
   */
  alreadyPresent: string[];
  /** A fresh read confirmed only part of an uncertain add. Wait before resubmitting the rest. */
  remaining?: string[];
  retryAfter?: number;
};

type EnsuredPlaylist = Pick<SongRequestApprovalResult, "playlist" | "created">;

type SelectedSong = { trackIds: ReadonlySet<string>; track: Pick<SpotifyPlaylistTrack, "id" | "name" | "artists"> };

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

function retryAfterSeconds(reservation: { expiresAt: Timestamp }) {
  return Math.max(1, Math.ceil((reservation.expiresAt.toMillis() - Date.now()) / 1_000));
}

/** Whether the event still has the same playlist link as when the approval started. */
function sameLink(event: EventRecord, before: EventRecord) {
  return event.spotifyPlaylistLinkId === before.spotifyPlaylistLinkId &&
    event.spotifyPlaylist?.id === before.spotifyPlaylist?.id &&
    event.spotifyPlaylist?.accountId === before.spotifyPlaylist?.accountId;
}

/**
 * The owner's approval of selected pending song requests.
 *
 * An approval first makes sure the event has a linked Spotify playlist: when none is linked, it creates a
 * playlist named after the event in the owner's connected account and links it with an empty synced tracklist.
 * It then adds the selected tracks (see `addTracks`). Requests are never changed: their counts follow the
 * tracklist.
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

  private async checkOpenEvent(ref: DocumentReference, session: VerifiedSession) {
    await this.db.runTransaction((transaction) => this.requireOwnedEvent(transaction, ref, session), { readOnly: true });
  }

  // Matches playlist linking: the owner needs a live session and current host approval.
  private async requireOwnedEvent(transaction: Transaction, ref: DocumentReference, session: VerifiedSession) {
    const event = openEventFromSnapshot(await transaction.get(ref));
    if (event?.ownerUid !== session.uid) throw new EventPlaylistUnavailable();
    await this.connections.requireHost(transaction, session);
    return event;
  }

  /**
   * Every selected track must be a stored request's track ID for this event, and no track ID of its song (joined
   * by relinking, as in the review list and request counts) may be on the saved tracklist. Returns each selected
   * track's song. An unsynced link is refused unless `allowUnsynced`: adding reads the live playlist anyway.
   */
  private async requirePending(
    transaction: Transaction,
    ref: DocumentReference,
    event: EventRecord,
    trackIds: string[],
    allowUnsynced = false,
  ): Promise<Map<string, SelectedSong>> {
    if (event.spotifyPlaylist && !event.spotifyTracklist && !allowUnsynced) throw new EventTracklistSyncRequired();
    const [snapshot, tracklist] = await Promise.all([
      transaction.get(ref.collection("songRequests")
        .select("participantId", "trackId", "requestedTrackId", "track", "createdAt")),
      event.spotifyPlaylist ? readTracklistParts(transaction, ref, event.spotifyTracklist) : null,
    ]);
    const linked = new Set(tracklist?.map(({ id }) => id));
    const songs = groupRequestsBySong(snapshot.docs.map((doc) => doc.data() as CountedRequest));

    const selected = new Map<string, SelectedSong>();
    for (const trackId of trackIds) {
      const song = songs.find(({ requests }) => requests.some((request) => request.trackId === trackId));
      const request = song?.requests.find((request) => request.trackId === trackId);
      if (!song || !request || [...song.trackIds].some((id) => linked.has(id))) throw new SongRequestsNotPending();
      selected.set(trackId, {
        trackIds: song.trackIds,
        track: { id: trackId, name: request.track.name, artists: request.track.artists },
      });
    }
    return selected;
  }

  private getPlaylistAccess(session: VerifiedSession) {
    if (!this.config) throw new SpotifyPlaylistError("spotify_unavailable");
    return this.connections.getPlaylistAccess(session, this.config, this.send);
  }

  /** Makes sure the event has a linked playlist, then adds the selected tracks whose songs aren't on it yet. */
  async approve(eventId: string, session: VerifiedSession, trackIds: string[]): Promise<SongRequestApprovalResult> {
    const ref = this.eventRef(eventId);
    const { playlist, created } = await this.ensurePlaylist(ref, session, trackIds);
    return { playlist, created, ...await this.addTracks(ref, session, trackIds) };
  }

  private async ensurePlaylist(ref: DocumentReference, session: VerifiedSession, trackIds: string[]): Promise<EnsuredPlaylist> {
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
      if (!recovered) await this.checkOpenEvent(ref, session);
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
  ): Promise<EnsuredPlaylist> {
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

  /**
   * Adds the selected tracks to the linked playlist through the owner's connection. The playlist is read first,
   * so songs already on it (added in Spotify, or by an earlier approval whose response was lost) get no second
   * copy. One approval at a time holds the add reservation, because Spotify accepts duplicates. The tracklist is
   * saved only when the link and saved tracklist are unchanged since the reservation.
   */
  private async addTracks(
    ref: DocumentReference,
    session: VerifiedSession,
    trackIds: string[],
  ): Promise<Omit<SongRequestApprovalResult, "playlist" | "created">> {
    const before = await this.db.runTransaction(async (transaction) => {
      const event = await this.requireOwnedEvent(transaction, ref, session);
      // The owner may have linked a playlist without syncing it while this approval created one.
      await this.requirePending(transaction, ref, event, trackIds, true);
      return event;
    }, { readOnly: true });
    const link = before.spotifyPlaylist;
    if (!link) throw new EventTracklistChanged();
    const access = await this.getPlaylistAccess(session);
    // The link belongs to the account that was connected when it was saved.
    if (access.accountId !== link.accountId) throw new SpotifyPlaylistError("playlist_unavailable");

    // Deadlines start before the reservation, so they end no later than it does.
    const start = Date.now();
    const attemptId = randomUUID();
    let reservation: SpotifyPlaylistAdd | undefined;
    const { selected, revision } = await runFirestoreWriteTransaction(this.db, async (transaction) => {
      const event = await this.requireOwnedEvent(transaction, ref, session);
      await this.connections.assertPlaylistAccessCurrent(transaction, session.uid, access);
      if (!sameLink(event, before)) throw new EventTracklistChanged();
      const selected = await this.requirePending(transaction, ref, event, trackIds, true);
      const current = event.spotifyPlaylistAdd;
      if (current && current.expiresAt.toMillis() > Date.now()) {
        throw new PlaylistAddInProgress(retryAfterSeconds(current), current.unconfirmed === true);
      }
      reservation = {
        attemptId,
        expiresAt: Timestamp.fromMillis(Date.now() + playlistAddReservationMs),
      };
      transaction.update(ref, { spotifyPlaylistAdd: reservation });
      // The playlist is read after this, so a sync that finished earlier can't be newer than that read.
      return { selected, revision: event.spotifyTracklist?.revision };
    });

    let tracklist: SpotifyPlaylistTrack[];
    let confirmedBeforeAdd: SpotifyPlaylistTrack[] | undefined;
    let refused: SpotifyPlaylistError | undefined;
    let addSent = false;
    const added: string[] = [];
    const alreadyPresent: string[] = [];
    try {
      const current = await readOwnedSpotifyPlaylistTracks(access, link.id, this.send, start + playlistReadBudgetMs);
      const present = new Set(current.map(({ id }) => id));
      const scheduled = new Set<string>();
      for (const [trackId, song] of selected) {
        if ([...song.trackIds].some((id) => present.has(id))) {
          confirmedBeforeAdd = current;
          alreadyPresent.push(trackId);
        } else if (scheduled.has(trackId)) {
          alreadyPresent.push(trackId);
        } else {
          added.push(trackId);
          // Another selected ID of the same song, joined by relinking, would be a second copy.
          for (const id of song.trackIds) scheduled.add(id);
        }
      }
      if (added.length) {
        await this.checkOpenEvent(ref, session);
        addSent = true;
        await addSpotifyPlaylistTracks(access, link.id, added, this.send,
          start + playlistReadBudgetMs + spotifyRequestTimeoutMs);
      }
      // Spotify appends added items in request order.
      tracklist = [...current, ...added.map((trackId) => selected.get(trackId)!.track)];
    } catch (error) {
      if (error instanceof SpotifyPlaylistAddUncertain) {
        // The add may still land. Keep other approvals out until it has had time to, then report the wait.
        const expiresAt = await this.holdAdd(ref, attemptId, reservation!.expiresAt);
        const playlists = new HostEventPlaylist(this.config, this.db, this.send);
        // Bound the read independently of the add. Never send another write to find out what landed.
        const deadline = Math.min(expiresAt.toMillis(), Date.now() + spotifyRequestTimeoutMs);
        const result = await playlists.reconcileApproval(ref.id, session, {
          playlistId: link.id, linkId: before.spotifyPlaylistLinkId, revision,
          connectionId: access.connectionId, attemptId,
        }, trackIds, { deadline, songs: selected }).catch((readError) => {
          if (readError instanceof SpotifyPlaylistError) return null;
          if (addSent && readError instanceof SpotifyConnectionError && readError.code === "sign_in_required") {
            throw new SessionEndedAfterAdd();
          }
          throw readError;
        });
        const retryAfter = retryAfterSeconds({ expiresAt });
        if (!result?.confirmedTrackIds.length) throw new SpotifyPlaylistAddUncertain(retryAfter);
        const confirmed = new Set(result.confirmedTrackIds);
        const outcome = {
          added: added.filter((id) => confirmed.has(id)),
          alreadyPresent: alreadyPresent.filter((id) => confirmed.has(id)),
        };
        if (result.remainingTrackIds.length) return { ...outcome, remaining: result.remainingTrackIds, retryAfter };
        await this.releaseAdd(ref, attemptId);
        return outcome;
      }
      if (!confirmedBeforeAdd || !(error instanceof SpotifyPlaylistError)) {
        await this.releaseAdd(ref, attemptId);
        throw error;
      }
      // A refused write doesn't undo songs confirmed by the initial read. Publish those and keep the error.
      tracklist = confirmedBeforeAdd;
      refused = error;
    }

    const parts = encodeTracklist(tracklist);
    const auditRef = ref.collection("auditEntries").doc();
    try {
      await runFirestoreWriteTransaction(this.db, async (transaction) => {
        const event = await this.requireOwnedEvent(transaction, ref, session);
        await this.connections.assertPlaylistAccessCurrent(transaction, session.uid, access);
        if (event.spotifyPlaylistAdd?.attemptId !== attemptId) return false;
        transaction.update(ref, { spotifyPlaylistAdd: FieldValue.delete() });
        // A playlist linked or synced meanwhile is newer than this result. Keep it.
        if (!sameLink(event, before) || event.spotifyTracklist?.revision !== revision) {
          return false;
        }
        replaceTracklistParts(transaction, ref, event.spotifyTracklist?.partCount ?? 0, parts);
        transaction.update(ref, { spotifyTracklist: { revision: randomUUID(), partCount: parts.length } });
        if (!refused && added.length) {
          transaction.create(auditRef, {
            action: "event_spotify_tracks_added",
            actorUid: session.uid,
            createdAt: FieldValue.serverTimestamp(),
          });
        }
        return true;
      }).then((saved) => {
        if (!saved) throw refused ?? new TracklistChangedAfterAdd();
      });
    } catch (error) {
      if (!(error instanceof TracklistChangedAfterAdd)) await this.releaseAdd(ref, attemptId);
      if (addSent && error instanceof SpotifyConnectionError && error.code === "sign_in_required") {
        throw new SessionEndedAfterAdd();
      }
      throw error;
    }
    if (refused) throw refused;
    return { added, alreadyPresent };
  }

  /**
   * Sets this attempt's reservation to end `playlistAddUnconfirmedHoldMs` from now and returns its expiry. The
   * attempt has finished, so the hold may end before the original lease would have. If the hold can't be saved,
   * the reservation keeps `fallback`, its original expiry.
   */
  private async holdAdd(ref: DocumentReference, attemptId: string, fallback: Timestamp): Promise<Timestamp> {
    try {
      return await runFirestoreWriteTransaction(this.db, async (transaction) => {
        const current = openEventFromSnapshot(await transaction.get(ref))?.spotifyPlaylistAdd;
        if (current?.attemptId !== attemptId) return current?.expiresAt ?? fallback;
        const expiresAt = Timestamp.fromMillis(Date.now() + playlistAddUnconfirmedHoldMs);
        const held: SpotifyPlaylistAdd = { attemptId, expiresAt, unconfirmed: true };
        transaction.update(ref, { spotifyPlaylistAdd: held });
        return expiresAt;
      });
    } catch {
      console.error("Taal could not hold a playlist add reservation.");
      return fallback;
    }
  }

  private async releaseAdd(ref: DocumentReference, attemptId: string) {
    try {
      await runFirestoreWriteTransaction(this.db, async (transaction) => {
        const current = openEventFromSnapshot(await transaction.get(ref))?.spotifyPlaylistAdd;
        if (current?.attemptId === attemptId) transaction.update(ref, { spotifyPlaylistAdd: FieldValue.delete() });
      });
    } catch {
      // The reservation still expires on its own. Report the original failure.
      console.error("Taal could not release a playlist add reservation.");
    }
  }

  /** Ends this attempt's reservation so the owner can retry right away. `uncertain` keeps it for recovery. */
  private async release(ref: DocumentReference, attemptId: string, uncertain: boolean) {
    try {
      await runFirestoreWriteTransaction(this.db, async (transaction) => {
        const current = openEventFromSnapshot(await transaction.get(ref))?.spotifyPlaylistCreation;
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

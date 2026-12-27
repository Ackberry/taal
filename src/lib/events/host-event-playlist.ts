import "server-only";

import { randomUUID } from "node:crypto";
import { FieldValue, getFirestore, type DocumentReference, type Transaction } from "firebase-admin/firestore";
import type { VerifiedSession } from "../auth/session.ts";
import { getFirebaseAdminApp } from "../firebase/admin.ts";
import { runFirestoreWriteTransaction } from "../firebase/firestore-transaction.ts";
import { SpotifyPlaylistError, type SpotifyConfig } from "../spotify/client.ts";
import { SpotifyConnections, type SpotifyPlaylistAccess } from "../spotify/connections.ts";
import {
  getOwnedSpotifyPlaylist,
  listOwnedSpotifyPlaylists,
  readOwnedSpotifyPlaylistTracks,
  reconcileSpotifyApproval,
  type PlaylistSummary,
  type ReconciliationOptions,
  type SpotifyPlaylistTrack,
} from "../spotify/playlists.ts";
import { isEventId, openEventFromSnapshot, type EventRecord } from "./event-record.ts";
import { encodeTracklist, readTracklistParts, replaceTracklistParts } from "./event-tracklist.ts";

export class EventPlaylistUnavailable extends Error {}
export class EventTracklistChanged extends Error {}

export class HostEventPlaylist {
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

  private async requireOwnedEvent(transaction: Transaction, ref: DocumentReference, session: VerifiedSession) {
    const event = openEventFromSnapshot(await transaction.get(ref));
    if (event?.ownerUid !== session.uid) throw new EventPlaylistUnavailable();
    await this.connections.requireHost(transaction, session);
    return event;
  }

  private getPlaylistAccess(session: VerifiedSession) {
    if (!this.config) throw new SpotifyPlaylistError("spotify_unavailable");
    return this.connections.getPlaylistAccess(session, this.config, this.send);
  }

  async read(eventId: string, session: VerifiedSession, offset = 0) {
    const ref = this.eventRef(eventId);
    const { event, tracklist } = await this.db.runTransaction(async (transaction) => {
      const event = await this.requireOwnedEvent(transaction, ref, session);
      const tracklist = await readTracklistParts(transaction, ref, event.spotifyTracklist);
      return { event, tracklist };
    }, { readOnly: true });
    const saved = event.spotifyPlaylist;
    const savedPlaylist = saved ? { id: saved.id, name: saved.name } : null;

    try {
      const access = await this.getPlaylistAccess(session);
      const choices = await listOwnedSpotifyPlaylists(access, offset, this.send);
      let warning: SpotifyPlaylistError["code"] | null = null;
      if (offset === 0 && saved) {
        if (saved.accountId !== access.accountId) {
          warning = "playlist_unavailable";
        } else if (!choices.playlists.some(({ id }) => id === saved.id)) {
          try {
            await getOwnedSpotifyPlaylist(access, saved.id, this.send);
          } catch (error) {
            if (!(error instanceof SpotifyPlaylistError) || error.code !== "playlist_unavailable") throw error;
            warning = error.code;
          }
        }
      }
      await this.db.runTransaction(async (transaction) => {
        await this.requireOwnedEvent(transaction, ref, session);
        await this.connections.assertPlaylistAccessCurrent(transaction, session.uid, access);
      }, { readOnly: true });
      return { eventName: event.name, savedPlaylist, tracklist, choices, warning };
    } catch (error) {
      if (!(error instanceof SpotifyPlaylistError)) throw error;
      await this.db.runTransaction((transaction) => this.requireOwnedEvent(transaction, ref, session), { readOnly: true });
      return { eventName: event.name, savedPlaylist, tracklist, choices: null, warning: error.code };
    }
  }

  async save(eventId: string, session: VerifiedSession, playlistId: string): Promise<PlaylistSummary> {
    const ref = this.eventRef(eventId);
    await this.db.runTransaction((transaction) => this.requireOwnedEvent(transaction, ref, session), { readOnly: true });

    const access = await this.getPlaylistAccess(session);
    const playlist = await getOwnedSpotifyPlaylist(access, playlistId, this.send);
    const auditRef = ref.collection("auditEntries").doc();
    const linkId = randomUUID();
    return runFirestoreWriteTransaction(this.db, async (transaction) => {
      const event = await this.requireOwnedEvent(transaction, ref, session);
      await this.connections.assertPlaylistAccessCurrent(transaction, session.uid, access);

      const saved = event.spotifyPlaylist;
      const { accountId } = access;
      const linkChanged = saved?.id !== playlist.id || saved.accountId !== accountId;
      if (linkChanged) {
        replaceTracklistParts(transaction, ref, event.spotifyTracklist?.partCount ?? 0, []);
      }
      if (linkChanged || saved?.name !== playlist.name) {
        transaction.update(ref, {
          spotifyPlaylist: { ...playlist, accountId },
          ...(linkChanged && { spotifyPlaylistLinkId: linkId, spotifyTracklist: FieldValue.delete() }),
        });
        transaction.create(auditRef, {
          action: "event_spotify_playlist_updated",
          actorUid: session.uid,
          createdAt: FieldValue.serverTimestamp(),
        });
      }
      return playlist;
    });
  }

  private async readSyncTarget(ref: DocumentReference, session: VerifiedSession, expectedPlaylistId: string) {
    const before = await this.db.runTransaction(
      (transaction) => this.requireOwnedEvent(transaction, ref, session),
      { readOnly: true },
    );
    const playlist = before.spotifyPlaylist;
    if (!playlist) throw new SpotifyPlaylistError("playlist_unavailable");
    if (playlist.id !== expectedPlaylistId) throw new EventTracklistChanged();
    return { before, playlist };
  }

  async syncTracklist(eventId: string, session: VerifiedSession, expectedPlaylistId: string) {
    const ref = this.eventRef(eventId);
    const { before, playlist } = await this.readSyncTarget(ref, session, expectedPlaylistId);
    const access = await this.getPlaylistAccess(session);
    if (access.accountId !== playlist.accountId) throw new SpotifyPlaylistError("playlist_unavailable");
    const tracks = await readOwnedSpotifyPlaylistTracks(access, playlist.id, this.send);
    await this.publishTracklist(ref, session, before, access, tracks);
    return tracks;
  }

  /** Use the target captured before the uncertain write, even if the same playlist has since been relinked. */
  async reconcileApproval(
    eventId: string,
    session: VerifiedSession,
    target: {
      playlistId: string;
      linkId: string | undefined;
      revision: string | undefined;
      connectionId: string;
      attemptId?: string;
    },
    selectedTrackIds: readonly string[],
    options?: ReconciliationOptions,
  ) {
    const ref = this.eventRef(eventId);
    const { before, playlist } = await this.readSyncTarget(ref, session, target.playlistId);
    if (before.spotifyPlaylistLinkId !== target.linkId || before.spotifyTracklist?.revision !== target.revision) {
      throw new EventTracklistChanged();
    }
    const access = await this.getPlaylistAccess(session);
    if (access.accountId !== playlist.accountId || access.connectionId !== target.connectionId) {
      throw new SpotifyPlaylistError("spotify_unavailable");
    }
    const result = await reconcileSpotifyApproval(access, playlist.id, selectedTrackIds, this.send, options);
    if (!result.confirmedTrackIds.length) return result;
    const revision = await this.publishTracklist(ref, session, before, access, result.tracks, target.attemptId);
    return { ...result, revision };
  }

  private async publishTracklist(
    ref: DocumentReference,
    session: VerifiedSession,
    before: EventRecord,
    access: SpotifyPlaylistAccess,
    tracks: SpotifyPlaylistTrack[],
    attemptId?: string,
  ) {
    const parts = encodeTracklist(tracks);
    const revision = randomUUID();

    await runFirestoreWriteTransaction(this.db, async (transaction) => {
      const current = await this.requireOwnedEvent(transaction, ref, session);
      await this.connections.assertPlaylistAccessCurrent(transaction, session.uid, access);
      // Detect a relink even if the host switched away and back. A competing
      // successful refresh also supersedes the revision this sync started from.
      if ((attemptId && current.spotifyPlaylistAdd?.attemptId !== attemptId) ||
          current.spotifyPlaylistLinkId !== before.spotifyPlaylistLinkId ||
          current.spotifyPlaylist?.id !== before.spotifyPlaylist?.id || current.spotifyPlaylist?.accountId !== access.accountId ||
          current.spotifyTracklist?.revision !== before.spotifyTracklist?.revision) {
        throw new EventTracklistChanged();
      }
      replaceTracklistParts(transaction, ref, current.spotifyTracklist?.partCount ?? 0, parts);
      transaction.update(ref, { spotifyTracklist: { revision, partCount: parts.length } });
    });
    return revision;
  }
}

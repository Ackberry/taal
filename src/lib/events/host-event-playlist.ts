import "server-only";

import { FieldValue, getFirestore, type DocumentReference, type Transaction } from "firebase-admin/firestore";
import type { VerifiedSession } from "../auth/session.ts";
import { getFirebaseAdminApp } from "../firebase/admin.ts";
import { runFirestoreWriteTransaction } from "../firebase/firestore-transaction.ts";
import { SpotifyPlaylistError, type SpotifyConfig } from "../spotify/client.ts";
import { SpotifyConnections } from "../spotify/connections.ts";
import { getOwnedSpotifyPlaylist, listOwnedSpotifyPlaylists, type PlaylistSummary } from "../spotify/playlists.ts";
import { isEventId, type EventRecord } from "./event-record.ts";

export class EventPlaylistUnavailable extends Error {}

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
    const event = (await transaction.get(ref)).data() as EventRecord | undefined;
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
    const event = await this.db.runTransaction(
      (transaction) => this.requireOwnedEvent(transaction, ref, session),
      { readOnly: true },
    );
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
      return { eventName: event.name, savedPlaylist, choices, warning };
    } catch (error) {
      if (!(error instanceof SpotifyPlaylistError)) throw error;
      await this.db.runTransaction((transaction) => this.requireOwnedEvent(transaction, ref, session), { readOnly: true });
      return { eventName: event.name, savedPlaylist, choices: null, warning: error.code };
    }
  }

  async save(eventId: string, session: VerifiedSession, playlistId: string): Promise<PlaylistSummary> {
    const ref = this.eventRef(eventId);
    await this.db.runTransaction((transaction) => this.requireOwnedEvent(transaction, ref, session), { readOnly: true });

    const access = await this.getPlaylistAccess(session);
    const playlist = await getOwnedSpotifyPlaylist(access, playlistId, this.send);
    const auditRef = ref.collection("auditEntries").doc();
    return runFirestoreWriteTransaction(this.db, async (transaction) => {
      const event = await this.requireOwnedEvent(transaction, ref, session);
      await this.connections.assertPlaylistAccessCurrent(transaction, session.uid, access);

      const saved = event.spotifyPlaylist;
      const { accountId } = access;
      if (saved?.id !== playlist.id || saved.accountId !== accountId || saved.name !== playlist.name) {
        transaction.update(ref, { spotifyPlaylist: { ...playlist, accountId } });
        transaction.create(auditRef, {
          action: "event_spotify_playlist_updated",
          actorUid: session.uid,
          createdAt: FieldValue.serverTimestamp(),
        });
      }
      return playlist;
    });
  }
}

import "server-only";

import { getAuth, type Auth } from "firebase-admin/auth";
import { FieldValue, getFirestore, type DocumentReference, type Firestore, type Transaction } from "firebase-admin/firestore";
import type { VerifiedSession } from "@/lib/auth/session";
import type { SpotifyConfig } from "@/lib/spotify/client";
import { SpotifyConnections } from "@/lib/spotify/connections";
import { removeOwnedSpotifyPlaylist } from "@/lib/spotify/playlists";
import { getFirebaseAdminApp } from "@/lib/firebase/admin";
import { runFirestoreWriteTransaction } from "@/lib/firebase/firestore-transaction";
import { readEventAttendance } from "./event-attendance";
import { EventEmailContacts } from "./event-email-contacts";
import { isEventId, type EventRecord } from "./event-record";

const batchSize = 100;

async function readRsvpRecipients(transaction: Transaction, event: DocumentReference) {
  const { confirmed, waitlisted } = await readEventAttendance(transaction, event.collection("participants"));
  const recipients = new Map<string, { uid: string; participantId: string }>();
  for (const { ref, participant: { uid } } of [...confirmed, ...waitlisted]) {
    if (typeof uid === "string" && uid && !recipients.has(uid)) recipients.set(uid, { uid, participantId: ref.id });
  }
  return recipients;
}

export class HostEventClosure {
  private readonly db: Firestore;
  private readonly auth: Pick<Auth, "getUsers">;

  constructor(db = getFirestore(getFirebaseAdminApp()), auth: Pick<Auth, "getUsers"> = getAuth(getFirebaseAdminApp())) {
    this.db = db;
    this.auth = auth;
  }

  async close(
    eventId: string,
    session: VerifiedSession,
    removal?: { config: SpotifyConfig | null; expectedPlaylistId?: string; send?: typeof fetch },
  ): Promise<"unavailable" | "closed" | "playlist_removal_failed"> {
    const playlist = await this.commitClosure(eventId, session.uid);
    if (playlist === false) return "unavailable";
    if (!playlist || !removal) return "closed";

    // Only the request that committed closure can remove its playlist, never a retry.
    const { config, expectedPlaylistId, send = fetch } = removal;
    if (!config || (expectedPlaylistId !== undefined && expectedPlaylistId !== playlist.id)) {
      return "playlist_removal_failed";
    }
    try {
      const access = await new SpotifyConnections(this.db).getPlaylistAccess(session, config, send);
      if (access.accountId !== playlist.accountId) return "playlist_removal_failed";
      await removeOwnedSpotifyPlaylist(access, playlist.id, send);
      return "closed";
    } catch {
      return "playlist_removal_failed";
    }
  }

  private async commitClosure(eventId: string, uid: string): Promise<false | null | NonNullable<EventRecord["spotifyPlaylist"]>> {
    if (!isEventId(eventId)) return false;
    const ref = this.db.collection("events").doc(eventId);

    // Keep the usual bulk Auth lookup outside the write transaction. Check ownership first.
    const audience = await this.db.runTransaction(async (transaction) => {
      const event = (await transaction.get(ref)).data() as EventRecord | undefined;
      if (event?.ownerUid !== uid) return false;
      if (event.closedAt) return null;
      return readRsvpRecipients(transaction, ref);
    }, { readOnly: true });
    if (audience === false) return false;
    if (audience === null) return null;

    const contacts = new EventEmailContacts(this.auth);
    await contacts.prefetch([...audience.keys()]);

    return runFirestoreWriteTransaction(this.db, async (transaction) => {
      const event = (await transaction.get(ref)).data() as EventRecord | undefined;
      if (event?.ownerUid !== uid) return false;
      if (event.closedAt) return null;

      // Re-read attendance here so the snapshot agrees with the RSVP writes that beat closure.
      const current = await readRsvpRecipients(transaction, ref);
      const eligible = await contacts.readEligible(transaction, ref, [...current.keys()]);
      const recipients = [...current.values()].filter(({ uid: guestUid }) => eligible.has(guestUid));
      const timestamp = FieldValue.serverTimestamp();
      transaction.update(ref, { closedAt: timestamp, listed: false });
      const batches = this.db.collection("eventEmailBatches");
      for (let index = 0; index < recipients.length; index += batchSize) {
        transaction.create(batches.doc(), {
          kind: "event-closure",
          eventId,
          eventName: event.name,
          recipients: recipients.slice(index, index + batchSize),
          state: "pending",
          createdAt: timestamp,
        });
      }
      return event.spotifyPlaylist ?? null;
    });
  }
}

import "server-only";

import { getFirestore, type Firestore } from "firebase-admin/firestore";
import { getFirebaseAdminApp } from "../firebase/admin.ts";
import type { SpotifyTrack } from "../spotify/track.ts";
import { isEventId, type EventRecord } from "./event-record.ts";
import type { SongRequestRecord } from "./song-request-record.ts";

/** A song request as the event owner sees it, including the guest's first name or nickname. */
export type HostSongRequest = { id: string; name: string; track: SpotifyTrack; createdAt: string };

/** The most requests returned in one list. The host review list (#81) can page past it. */
export const hostSongRequestLimit = 500;

/** Lists an event's song requests for its owner, oldest first. Returns `null` for anyone else. */
export class HostSongRequests {
  private readonly db;

  constructor(db: Firestore = getFirestore(getFirebaseAdminApp())) {
    this.db = db;
  }

  async list(eventId: string, uid: string): Promise<HostSongRequest[] | null> {
    if (!isEventId(eventId)) return null;

    const eventRef = this.db.collection("events").doc(eventId);
    return this.db.runTransaction(async (transaction) => {
      const event = (await transaction.get(eventRef)).data() as EventRecord | undefined;
      if (event?.ownerUid !== uid) return null;

      const snapshot = await transaction.get(
        eventRef.collection("songRequests").orderBy("createdAt").limit(hostSongRequestLimit),
      );
      return snapshot.docs.map((doc) => {
        const { name, track, createdAt } = doc.data() as SongRequestRecord;
        return { id: doc.id, name, track, createdAt: createdAt.toDate().toISOString() };
      });
    }, { readOnly: true });
  }
}

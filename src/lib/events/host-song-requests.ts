import "server-only";

import { getFirestore, type Firestore } from "firebase-admin/firestore";
import { getFirebaseAdminApp } from "../firebase/admin.ts";
import type { SpotifyTrack } from "../spotify/track.ts";
import { isEventId, type EventRecord } from "./event-record.ts";
import { songRequestAvailability, type SongRequestAvailability } from "./song-request-availability.ts";
import type { SongRequestRecord } from "./song-request-record.ts";

/** A song request as the event owner sees it, including the guest's first name or nickname. */
export type HostSongRequest = { id: string; name: string; track: SpotifyTrack; createdAt: string };

/**
 * The owner's list. `truncated` is true when more requests exist past the limit. `availability` says
 * whether guests can submit; requests stay listed while submissions are closed.
 */
export type HostSongRequestList = {
  requests: HostSongRequest[];
  truncated: boolean;
  availability: SongRequestAvailability;
};

/** The most requests returned in one list. The host review list (#81) can page past it. */
export const hostSongRequestLimit = 500;

/**
 * Lists an event's song requests for its owner, oldest first. Returns `null` for anyone else.
 * Each `id` is `{participantId}_{trackId}`; the participant key lets later host tools act on one guest's requests.
 */
export class HostSongRequests {
  private readonly db;

  constructor(db: Firestore = getFirestore(getFirebaseAdminApp())) {
    this.db = db;
  }

  async list(eventId: string, uid: string, limit = hostSongRequestLimit): Promise<HostSongRequestList | null> {
    if (!isEventId(eventId)) return null;

    const eventRef = this.db.collection("events").doc(eventId);
    return this.db.runTransaction(async (transaction) => {
      const event = (await transaction.get(eventRef)).data() as EventRecord | undefined;
      if (event?.ownerUid !== uid) return null;

      const snapshot = await transaction.get(
        // Read one extra request to tell the owner whether the list was cut off.
        eventRef.collection("songRequests").orderBy("createdAt").limit(limit + 1),
      );
      const requests = snapshot.docs.slice(0, limit).map((doc) => {
        const { name, track, createdAt } = doc.data() as SongRequestRecord;
        return { id: doc.id, name, track, createdAt: createdAt.toDate().toISOString() };
      });
      return { requests, truncated: snapshot.size > limit, availability: songRequestAvailability(event, Date.now()) };
    }, { readOnly: true });
  }
}

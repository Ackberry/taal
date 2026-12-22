import "server-only";

import { FieldValue, getFirestore, Timestamp, type Firestore } from "firebase-admin/firestore";
import { getFirebaseAdminApp } from "../firebase/admin.ts";
import { runFirestoreWriteTransaction } from "../firebase/firestore-transaction.ts";
import { isEventId, type EventRecord } from "./event-record.ts";
import { songRequestsOpen } from "./song-request-record.ts";

/** The owner's view of whether guests can submit. `closedAt` is the manual close time, if any. */
export type SongRequestAvailability = { open: boolean; closedAt: string | null };

/** Reads `{ open }`, the only field accepted when the owner closes or reopens song requests. */
export function parseSongRequestAvailability(body: unknown): { open: boolean } | null {
  if (!body || typeof body !== "object" || Array.isArray(body)) return null;
  const keys = Object.keys(body);
  if (keys.length !== 1 || keys[0] !== "open") return null;
  const { open } = body as { open: unknown };
  return typeof open === "boolean" ? { open } : null;
}

export function songRequestAvailability(event: EventRecord): SongRequestAvailability {
  return { open: songRequestsOpen(event), closedAt: event.songRequestsClosedAt?.toDate().toISOString() ?? null };
}

/**
 * Lets the event owner close and reopen song requests. Closing records `songRequestsClosedAt` on the
 * event and keeps the first close time when repeated. Reopening clears it. Guest submissions check
 * the same field again in the transaction that stores a request, so a close applies to the next one.
 */
export class HostSongRequestAvailability {
  private readonly db;

  constructor(db: Firestore = getFirestore(getFirebaseAdminApp())) {
    this.db = db;
  }

  /** Returns `null` for anyone but the owner. */
  async update(eventId: string, uid: string, open: boolean): Promise<SongRequestAvailability | null> {
    if (!isEventId(eventId)) return null;

    const eventRef = this.db.collection("events").doc(eventId);
    const auditRef = eventRef.collection("auditEntries").doc();
    return runFirestoreWriteTransaction(this.db, async (transaction) => {
      const event = (await transaction.get(eventRef)).data() as EventRecord | undefined;
      if (event?.ownerUid !== uid) return null;

      const closedAt = open ? null : event.songRequestsClosedAt ?? Timestamp.now();
      if ((closedAt?.toMillis() ?? null) !== (event.songRequestsClosedAt?.toMillis() ?? null)) {
        // Writing the event document also makes concurrent guest submissions retry against the new state.
        transaction.update(eventRef, { songRequestsClosedAt: closedAt });
        transaction.create(auditRef, {
          action: open ? "event_song_requests_reopened" : "event_song_requests_closed",
          actorUid: uid,
          createdAt: FieldValue.serverTimestamp(),
        });
      }
      return songRequestAvailability({ ...event, songRequestsClosedAt: closedAt });
    });
  }
}

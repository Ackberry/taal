import "server-only";

import { FieldValue, getFirestore, Timestamp, type Firestore } from "firebase-admin/firestore";
import { getFirebaseAdminApp } from "../firebase/admin.ts";
import { runFirestoreWriteTransaction } from "../firebase/firestore-transaction.ts";
import { parseUtcTimestamp } from "../time/utc-timestamp.ts";
import { isEventId, openEventFromSnapshot, type EventRecord } from "./event-record.ts";
import { songRequestsOpen } from "./song-request-record.ts";

/**
 * The owner's view of whether guests can submit. While closed, `closedAt` is when requests closed and
 * `closedBy` says whether the owner closed them or a scheduled time passed; both are `null` while open.
 * `closesAt` is a scheduled closing time still ahead, or `null`. Times are ISO strings.
 */
export type SongRequestAvailability = {
  open: boolean;
  closedAt: string | null;
  closedBy: "owner" | "schedule" | null;
  closesAt: string | null;
};

/** The latest closing time the owner can schedule, measured from the server's clock. */
export const maxSongRequestCloseDelayMs = 366 * 24 * 60 * 60 * 1_000;

/** Either `{ open }` to close or reopen now, or `{ closesAt }` to schedule a closing time or clear it. */
export type SongRequestAvailabilityChange = { open: boolean } | { closesAt: Date | null };

/**
 * Reads exactly one field: a boolean `open`, or `closesAt` as a UTC ISO timestamp with milliseconds
 * or `null`. Whether the time is in the allowed range is checked against the server's clock on save.
 */
export function parseSongRequestAvailability(body: unknown): SongRequestAvailabilityChange | null {
  if (!body || typeof body !== "object" || Array.isArray(body)) return null;
  const keys = Object.keys(body);
  if (keys.length !== 1) return null;
  if (keys[0] === "open") {
    const { open } = body as { open: unknown };
    return typeof open === "boolean" ? { open } : null;
  }
  if (keys[0] === "closesAt") {
    const { closesAt } = body as { closesAt: unknown };
    if (closesAt === null) return { closesAt: null };
    const date = parseUtcTimestamp(closesAt);
    return date ? { closesAt: date } : null;
  }
  return null;
}

export function songRequestAvailability(event: EventRecord, now: number): SongRequestAvailability {
  const closeAt = event.songRequestsCloseAt ?? null;
  const scheduleDue = closeAt !== null && closeAt.toMillis() <= now;
  const manual = event.songRequestsClosedAt ?? null;
  const closedAt = manual ?? (scheduleDue ? closeAt : null);
  return {
    open: songRequestsOpen(event, now),
    closedAt: closedAt?.toDate().toISOString() ?? null,
    closedBy: manual ? "owner" : scheduleDue ? "schedule" : null,
    closesAt: closeAt && !scheduleDue ? closeAt.toDate().toISOString() : null,
  };
}

type AvailabilityFields = Pick<EventRecord, "songRequestsClosedAt" | "songRequestsCloseAt">;

/** `null` for anyone but the owner, or `invalid_closing_time` for a time outside the allowed range. */
export type SongRequestAvailabilityResult = SongRequestAvailability | null | "invalid_closing_time";

/**
 * Lets the event owner close, reopen, and schedule a close for song requests.
 *
 * Closing records `songRequestsClosedAt` and keeps the first close time when repeated. Reopening clears
 * it and also clears a scheduled time that has already passed, so an expired schedule can't close
 * requests again. A scheduled time still ahead stays in place. Scheduling stores `songRequestsCloseAt`,
 * which replaces any earlier schedule, and `null` clears it; a manual close stays in place either way.
 * Guest submissions check both fields again in the transaction that stores a request.
 */
export class HostSongRequestAvailability {
  private readonly db;

  constructor(db: Firestore = getFirestore(getFirebaseAdminApp())) {
    this.db = db;
  }

  async update(eventId: string, uid: string, change: SongRequestAvailabilityChange): Promise<SongRequestAvailabilityResult> {
    if (!isEventId(eventId)) return null;

    const eventRef = this.db.collection("events").doc(eventId);
    const auditRef = eventRef.collection("auditEntries").doc();
    return runFirestoreWriteTransaction(this.db, async (transaction) => {
      const event = openEventFromSnapshot(await transaction.get(eventRef));
      if (event?.ownerUid !== uid) return null;

      const now = Date.now();
      const closeAt = event.songRequestsCloseAt ?? null;
      const fields: AvailabilityFields = {};
      let audit: Record<string, unknown> | null = null;

      if ("open" in change) {
        if (change.open) {
          if (event.songRequestsClosedAt) fields.songRequestsClosedAt = null;
          if (closeAt && closeAt.toMillis() <= now) fields.songRequestsCloseAt = null;
        } else if (songRequestsOpen(event, now)) {
          fields.songRequestsClosedAt = Timestamp.fromMillis(now);
        }
        // Only a change between open and closed is audited; clearing a stale field alone is not.
        const reopened = change.open && !songRequestsOpen(event, now);
        if (reopened || fields.songRequestsClosedAt) {
          audit = { action: change.open ? "event_song_requests_reopened" : "event_song_requests_closed" };
        }
      } else {
        const next = change.closesAt;
        if (next && (next.getTime() <= now || next.getTime() > now + maxSongRequestCloseDelayMs)) {
          return "invalid_closing_time" as const;
        }
        if ((next?.getTime() ?? null) !== (closeAt?.toMillis() ?? null)) {
          fields.songRequestsCloseAt = next && Timestamp.fromDate(next);
          audit = next
            ? { action: "event_song_requests_close_scheduled", closesAt: fields.songRequestsCloseAt }
            : { action: "event_song_requests_close_cleared" };
        }
      }

      if (Object.keys(fields).length) {
        // Writing the event document also makes concurrent guest submissions retry against the new state.
        transaction.update(eventRef, fields);
      }
      if (audit) transaction.create(auditRef, { ...audit, actorUid: uid, createdAt: FieldValue.serverTimestamp() });
      return songRequestAvailability({ ...event, ...fields }, now);
    });
  }
}

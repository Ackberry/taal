import "server-only";

import { Timestamp, type Firestore } from "firebase-admin/firestore";
import { runFirestoreWriteTransaction } from "../firebase/firestore-transaction.ts";
import { eventAccountKey, isActiveEventGuest, type EventParticipant } from "./event-participant.ts";
import { isEventId, type EventRecord } from "./event-record.ts";

/** Spotify lookups per guest and event in each window. Searches and pasted links share this budget. */
export const guestTrackLookupLimit = 30;
const lookupWindowMs = 60 * 1_000;

type LookupWindow = { count: number; resetsAt: Timestamp };

/** The rate-limit message for searches and pasted links, which draw on the same budget. */
export function trackLookupRateLimitMessage(retryAfter: number): string {
  return `Too many song lookups. Try again in ${retryAfter} ${retryAfter === 1 ? "second" : "seconds"}.`;
}

export type GuestTrackAccessDenied =
  | { status: "event_unavailable" }
  | { status: "confirmed_rsvp_required" }
  | { status: "rate_limited"; retryAfter: number };

export type GuestTrackAccessResult = GuestTrackAccessDenied | { status: "allowed" };

/**
 * Checks that `uid` is an active, unblocked guest of an existing event with a confirmed RSVP.
 * Returns `null` when the guest may find and request songs. The host is refused: song requests come
 * from confirmed guests, and the host curates the playlist in Spotify instead.
 */
export function checkConfirmedGuest(
  event: EventRecord | undefined,
  guest: EventParticipant | undefined,
  uid: string,
): Exclude<GuestTrackAccessDenied, { status: "rate_limited" }> | null {
  if (!event) return { status: "event_unavailable" };
  if (event.ownerUid === uid) return { status: "confirmed_rsvp_required" };
  if (!isActiveEventGuest(guest)) return { status: "event_unavailable" };
  if (guest.rsvpStatus !== "confirmed") return { status: "confirmed_rsvp_required" };
  return null;
}

/**
 * Decides whether a guest may look up Spotify tracks for an event. Membership, RSVP status, and the
 * per-guest budget are checked and counted in one Firestore transaction before Taal contacts Spotify.
 */
export class GuestTrackAccess {
  private readonly db;

  constructor(db: Firestore) {
    this.db = db;
  }

  async authorize(eventId: string, uid: string): Promise<GuestTrackAccessResult> {
    if (!isEventId(eventId)) return { status: "event_unavailable" };

    const eventRef = this.db.collection("events").doc(eventId);
    const accountKey = eventAccountKey(uid);
    const guestRef = eventRef.collection("participants").doc(accountKey);
    const windowRef = eventRef.collection("trackSearchAttempts").doc(accountKey);

    return runFirestoreWriteTransaction(this.db, async (transaction): Promise<GuestTrackAccessResult> => {
      const [eventSnapshot, guestSnapshot, windowSnapshot] = await transaction.getAll(eventRef, guestRef, windowRef);
      const event = eventSnapshot.data() as EventRecord | undefined;
      const guest = guestSnapshot.data() as EventParticipant | undefined;
      const denied = checkConfirmedGuest(event, guest, uid);
      if (denied) return denied;

      const now = Date.now();
      const previous = windowSnapshot.data() as LookupWindow | undefined;
      const window = previous && previous.resetsAt.toMillis() > now
        ? previous
        : { count: 0, resetsAt: Timestamp.fromMillis(now + lookupWindowMs) };
      if (window.count >= guestTrackLookupLimit) {
        return { status: "rate_limited", retryAfter: Math.max(1, Math.ceil((window.resetsAt.toMillis() - now) / 1_000)) };
      }
      transaction.set(windowRef, { count: window.count + 1, resetsAt: window.resetsAt });
      return { status: "allowed" };
    });
  }
}

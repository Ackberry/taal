import "server-only";

import { getAuth } from "firebase-admin/auth";
import { FieldValue, getFirestore, Timestamp, type DocumentReference, type Firestore, type Transaction } from "firebase-admin/firestore";
import { getFirebaseAdminApp } from "@/lib/firebase/admin";
import { runFirestoreWriteTransaction } from "@/lib/firebase/firestore-transaction";
import { AnnouncementRecipients } from "./announcement-email-queue";
import { hasEventGrant } from "./event-grants";
import { eventAccountKey, isActiveEventGuest, type EventParticipant } from "./event-participant";
import { isEventId, openEventFromSnapshot, type EventRecord } from "./event-record";

/** The most posts one board read returns, newest first. */
export const eventBoardReadLimit = 100;

/** The fields of an event announcement that board readers receive. */
export type EventAnnouncement = { id: string; text: string; publishedAt: string };

/** Who is reading or posting, as established inside the board's Firestore transaction. */
export type EventBoardViewer = {
  transaction: Transaction;
  eventRef: DocumentReference;
  event: EventRecord;
  uid: string;
  role: "owner" | "confirmed_guest";
  guest?: EventParticipant;
};

/**
 * Decides whether a viewer who can already read the board may also post to it. The board only consults
 * the policy for the event owner and guests with a current confirmed RSVP, so a policy never needs to
 * repeat those checks. Reads must use the given transaction so the decision commits with the post.
 */
export interface EventAnnouncementPostingPolicy {
  canPost(viewer: EventBoardViewer): Promise<boolean>;
}

/** Only the event owner posts. */
export const eventOwnerPostingPolicy: EventAnnouncementPostingPolicy = {
  async canPost({ role }) {
    return role === "owner";
  },
};

/**
 * The current rule: the owner, or a confirmed guest the owner granted `postAnnouncements` for this event.
 * The grant is read from the participant record loaded in the board's transaction, so revoking it, or a
 * cancellation or removal, refuses the next post even from a page opened earlier. Grants for other
 * events and the editing grant don't count.
 */
export const eventGrantPostingPolicy: EventAnnouncementPostingPolicy = {
  async canPost(viewer) {
    return (await eventOwnerPostingPolicy.canPost(viewer)) ||
      (viewer.role === "confirmed_guest" && hasEventGrant(viewer.guest, "postAnnouncements"));
  },
};

type BoardDenied = { status: "event_unavailable" } | { status: "confirmed_rsvp_required" };

export type EventBoardReadResult = BoardDenied | {
  status: "allowed";
  announcements: EventAnnouncement[];
  /** True when older posts exist beyond the newest `eventBoardReadLimit`. */
  truncated: boolean;
  canPublish: boolean;
};

export type EventBoardPublishResult = BoardDenied | { status: "posting_not_allowed" } | {
  status: "published";
  announcement: EventAnnouncement;
};

/**
 * Owns an event's private announcement board. Every read and post checks the current membership and
 * RSVP state in the same transaction that touches the posts, so a cancellation, removal, or block takes
 * effect on the next request. Waitlisted guests see the full history once they are confirmed.
 */
export class EventAnnouncements {
  private readonly db: Firestore;
  private readonly postingPolicy: EventAnnouncementPostingPolicy;
  private readonly recipients: () => AnnouncementRecipients;

  constructor(
    db: Firestore = getFirestore(getFirebaseAdminApp()),
    postingPolicy: EventAnnouncementPostingPolicy = eventGrantPostingPolicy,
    recipients: () => AnnouncementRecipients = () => new AnnouncementRecipients(getAuth(getFirebaseAdminApp())),
  ) {
    this.db = db;
    this.postingPolicy = postingPolicy;
    this.recipients = recipients;
  }

  async read(eventId: string, uid: string): Promise<EventBoardReadResult> {
    if (!isEventId(eventId)) return { status: "event_unavailable" };

    return this.db.runTransaction(async (transaction): Promise<EventBoardReadResult> => {
      const viewer = await this.readViewer(transaction, eventId, uid);
      if ("status" in viewer) return viewer;

      const [{ announcements, truncated }, canPublish] = await Promise.all([
        this.listAnnouncements(transaction, viewer.eventRef),
        this.postingPolicy.canPost(viewer),
      ]);
      return { status: "allowed", announcements, truncated, canPublish };
    }, { readOnly: true });
  }

  async publish(eventId: string, uid: string, text: string): Promise<EventBoardPublishResult> {
    if (!isEventId(eventId)) return { status: "event_unavailable" };

    // Check permission before looking up guest accounts, so a refused caller never reaches Firebase Auth.
    const denied = await this.db.runTransaction(async (transaction): Promise<EventBoardPublishResult | null> => {
      const viewer = await this.readViewer(transaction, eventId, uid);
      if ("status" in viewer) return viewer;
      return (await this.postingPolicy.canPost(viewer)) ? null : { status: "posting_not_allowed" };
    }, { readOnly: true });
    if (denied) return denied;

    const recipients = this.recipients();
    await recipients.prefetch(this.db.collection("events").doc(eventId));

    // The transaction checks permission again, so a revocation or cancellation since the check above still wins.
    return runFirestoreWriteTransaction(this.db, async (transaction): Promise<EventBoardPublishResult> => {
      const viewer = await this.readViewer(transaction, eventId, uid);
      if ("status" in viewer) return viewer;
      if (!(await this.postingPolicy.canPost(viewer))) return { status: "posting_not_allowed" };
      // Recipients are fixed now: a guest confirmed or given an address later isn't emailed this post.
      const emailTo = await recipients.read(transaction, viewer.eventRef);

      const post = viewer.eventRef.collection("announcements").doc();
      const publishedAt = Timestamp.now();
      transaction.create(post, { text, authorUid: uid, publishedAt });
      // Every publication is audited with the event's other changes. The entry outlives the author's access.
      transaction.create(viewer.eventRef.collection("auditEntries").doc(), {
        action: "event_announcement_published",
        actorUid: uid,
        announcementId: post.id,
        createdAt: FieldValue.serverTimestamp(),
      });
      recipients.write(transaction, viewer.eventRef, emailTo);
      return { status: "published", announcement: { id: post.id, text, publishedAt: publishedAt.toDate().toISOString() } };
    });
  }

  private async readViewer(transaction: Transaction, eventId: string, uid: string): Promise<EventBoardViewer | BoardDenied> {
    const eventRef = this.db.collection("events").doc(eventId);
    const guestRef = eventRef.collection("participants").doc(eventAccountKey(uid));
    const [eventSnapshot, guestSnapshot] = await transaction.getAll(eventRef, guestRef);
    const event = openEventFromSnapshot(eventSnapshot);
    if (!event) return { status: "event_unavailable" };
    if (event.ownerUid === uid) return { transaction, eventRef, event, uid, role: "owner" };

    const guest = guestSnapshot.data() as EventParticipant | undefined;
    // Former, removed, and blocked guests get the same answer as accounts that never joined.
    if (!isActiveEventGuest(guest)) return { status: "event_unavailable" };
    if (guest.rsvpStatus !== "confirmed") return { status: "confirmed_rsvp_required" };
    return { transaction, eventRef, event, uid, role: "confirmed_guest", guest };
  }

  private async listAnnouncements(transaction: Transaction, eventRef: DocumentReference) {
    // Read one extra post to learn whether older posts exist without counting the whole board.
    const query = eventRef.collection("announcements").orderBy("publishedAt", "desc").limit(eventBoardReadLimit + 1);
    const posts = await transaction.get(query);
    const announcements: EventAnnouncement[] = [];
    for (const post of posts.docs.slice(0, eventBoardReadLimit)) {
      const text: unknown = post.get("text");
      const publishedAt: unknown = post.get("publishedAt");
      if (typeof text === "string" && publishedAt instanceof Timestamp) {
        announcements.push({ id: post.id, text, publishedAt: publishedAt.toDate().toISOString() });
      }
    }
    return { announcements, truncated: posts.size > eventBoardReadLimit };
  }
}

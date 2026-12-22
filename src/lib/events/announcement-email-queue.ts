import "server-only";

import type { Auth } from "firebase-admin/auth";
import { FieldValue, type DocumentReference, type Transaction } from "firebase-admin/firestore";
import { isActiveEventGuest, type EventParticipant } from "./event-participant";

/** A guest who had an email address when the announcement was published. */
export type AnnouncementRecipient = { participantId: string; uid: string; joinedAt: unknown };

/** What Firebase Auth said about an account: whether it can receive email, and whether it has its own address. */
type AccountStatus = { enabled: boolean; hasAccountEmail: boolean };

const batchSize = 100;
// Firebase Auth's getUsers accepts at most 100 identifiers per call.
const authLookupSize = 100;

function confirmedGuests(event: DocumentReference) {
  return event.collection("participants").where("rsvpStatus", "==", "confirmed");
}

/**
 * Records who an announcement is emailed to, fixed at publication: active, unblocked guests with a confirmed
 * RSVP whose enabled account has an email address, either the account's own or a saved contact email. The
 * email worker matches this rule when it resolves addresses, sends to the address saved at delivery time,
 * and skips recipients who no longer hold the same confirmed membership.
 *
 * Firebase Auth can't join a Firestore transaction, so account lookups run around it. `prefetch` loads the
 * accounts of guests confirmed before the transaction starts. `read` runs inside the transaction: it reads the
 * confirmed guests and their saved contacts there, and looks up only accounts the prefetch didn't cover, such
 * as a guest confirmed in between. Lookups are cached on the instance, so a retried transaction doesn't repeat
 * them. A failed lookup throws, so the publication fails as a whole and the author can try again: no post is
 * stored without its recipients and none is stored twice.
 */
export class AnnouncementRecipients {
  private readonly accounts = new Map<string, AccountStatus>();
  private readonly auth: Pick<Auth, "getUsers">;

  constructor(auth: Pick<Auth, "getUsers">) {
    this.auth = auth;
  }

  /** Loads the accounts of the event's currently confirmed guests. Call outside the transaction. */
  async prefetch(event: DocumentReference): Promise<void> {
    const snapshot = await confirmedGuests(event).get();
    await this.loadAccounts(snapshot.docs.flatMap((doc) => {
      const guest = doc.data() as EventParticipant;
      return isActiveEventGuest(guest) && typeof guest.uid === "string" ? [guest.uid] : [];
    }));
  }

  /** Reads the recipients inside the publishing transaction. Call before the transaction's writes. */
  async read(transaction: Transaction, event: DocumentReference): Promise<AnnouncementRecipient[]> {
    const snapshot = await transaction.get(confirmedGuests(event));
    const guests = snapshot.docs.flatMap((doc) => {
      const guest = doc.data() as EventParticipant;
      return isActiveEventGuest(guest) && typeof guest.uid === "string"
        ? [{ participantId: doc.id, uid: guest.uid, joinedAt: guest.joinedAt ?? null }]
        : [];
    });
    await this.loadAccounts(guests.map(({ uid }) => uid));

    const enabled = guests.filter(({ uid }) => this.accounts.get(uid)?.enabled);
    const needContact = enabled.filter(({ uid }) => !this.accounts.get(uid)?.hasAccountEmail);
    const contacts = event.firestore.collection("guestContacts");
    const saved = needContact.length === 0
      ? []
      : await transaction.getAll(...needContact.map(({ uid }) => contacts.doc(uid)));
    const withContact = new Set(saved.flatMap((doc) => {
      const email: unknown = doc.get("contactEmail");
      return typeof email === "string" && email.length > 0 ? [doc.id] : [];
    }));
    return enabled.filter(({ uid }) => this.accounts.get(uid)?.hasAccountEmail || withContact.has(uid));
  }

  /**
   * Writes the recipients in batches of 100 for the email worker. Batches carry only who to email, never the
   * announcement or its author. No batch is written when nobody had an address.
   */
  write(transaction: Transaction, event: DocumentReference, recipients: AnnouncementRecipient[]): void {
    const batches = event.firestore.collection("eventEmailBatches");
    for (let index = 0; index < recipients.length; index += batchSize) {
      transaction.create(batches.doc(), {
        kind: "announcement",
        eventId: event.id,
        recipients: recipients.slice(index, index + batchSize),
        state: "pending",
        createdAt: FieldValue.serverTimestamp(),
      });
    }
  }

  private async loadAccounts(uids: string[]) {
    const missing = [...new Set(uids)].filter((uid) => !this.accounts.has(uid));
    for (let index = 0; index < missing.length; index += authLookupSize) {
      const chunk = missing.slice(index, index + authLookupSize);
      const { users } = await this.auth.getUsers(chunk.map((uid) => ({ uid })));
      // Accounts Auth didn't find stay disabled, like accounts that were turned off.
      for (const uid of chunk) this.accounts.set(uid, { enabled: false, hasAccountEmail: false });
      for (const user of users) {
        this.accounts.set(user.uid, { enabled: !user.disabled, hasAccountEmail: Boolean(user.email) });
      }
    }
  }
}

import "server-only";

import type { Auth } from "firebase-admin/auth";
import { FieldValue, type DocumentReference, type Transaction } from "firebase-admin/firestore";
import { EventEmailContacts } from "./event-email-contacts";
import { isActiveEventGuest, type EventParticipant } from "./event-participant";

/** A guest who had an email address when the announcement was published. */
export type AnnouncementRecipient = { participantId: string; uid: string; joinedAt: unknown };

const batchSize = 100;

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
  private readonly contacts: EventEmailContacts;

  constructor(auth: Pick<Auth, "getUsers">) {
    this.contacts = new EventEmailContacts(auth);
  }

  /** Loads the accounts of the event's currently confirmed guests. Call outside the transaction. */
  async prefetch(event: DocumentReference): Promise<void> {
    const snapshot = await confirmedGuests(event).get();
    await this.contacts.prefetch(snapshot.docs.flatMap((doc) => {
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
    const eligible = await this.contacts.readEligible(transaction, event, guests.map(({ uid }) => uid));
    return guests.filter(({ uid }) => eligible.has(uid));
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
}

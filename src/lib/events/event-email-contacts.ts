import "server-only";

import type { Auth } from "firebase-admin/auth";
import type { DocumentReference, Transaction } from "firebase-admin/firestore";

/** What Firebase Auth said about an account: whether it can receive email, and whether it has its own address. */
type AccountStatus = { enabled: boolean; hasAccountEmail: boolean };

// Firebase Auth's getUsers accepts at most 100 identifiers per call.
const authLookupSize = 100;

/** Resolves whether an RSVP guest has an email address without storing that address in a notice. */
export class EventEmailContacts {
  private readonly accounts = new Map<string, AccountStatus>();

  private readonly auth: Pick<Auth, "getUsers">;

  constructor(auth: Pick<Auth, "getUsers">) {
    this.auth = auth;
  }

  async prefetch(uids: string[]) {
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

  /** Read saved addresses in the same transaction that fixes the audience for the notice. */
  async readEligible(transaction: Transaction, event: DocumentReference, uids: string[]): Promise<Set<string>> {
    await this.prefetch(uids);

    const enabled = uids.filter((uid) => this.accounts.get(uid)?.enabled);
    const needContact = enabled.filter((uid) => !this.accounts.get(uid)?.hasAccountEmail);
    const contacts = event.firestore.collection("guestContacts");
    const saved = needContact.length === 0
      ? []
      : await transaction.getAll(...needContact.map((uid) => contacts.doc(uid)));
    const withContact = new Set(saved.flatMap((doc) => {
      const email: unknown = doc.get("contactEmail");
      return typeof email === "string" && email.length > 0 ? [doc.id] : [];
    }));
    return new Set(enabled.filter((uid) => this.accounts.get(uid)?.hasAccountEmail || withContact.has(uid)));
  }
}

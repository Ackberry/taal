import "server-only";

import { getFirestore } from "firebase-admin/firestore";
import { getFirebaseAdminApp } from "@/lib/firebase/admin";

export class GuestContacts {
  private readonly contacts;

  constructor(db = getFirestore(getFirebaseAdminApp())) {
    this.contacts = db.collection("guestContacts");
  }

  async readEmail(uid: string): Promise<string | null> {
    const email: unknown = (await this.contacts.doc(uid).get()).get("contactEmail");
    return typeof email === "string" ? email : null;
  }

  async saveEmail(uid: string, contactEmail: string): Promise<void> {
    await this.contacts.doc(uid).set({ contactEmail }, { merge: true });
  }
}

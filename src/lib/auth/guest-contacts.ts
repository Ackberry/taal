import "server-only";

import { getFirestore } from "firebase-admin/firestore";
import { getFirebaseAdminApp } from "@/lib/firebase/admin";

export class GuestContacts {
  private readonly contacts;

  constructor(db = getFirestore(getFirebaseAdminApp())) {
    this.contacts = db.collection("guestContacts");
  }

  async saveEmail(uid: string, contactEmail: string): Promise<void> {
    await this.contacts.doc(uid).set({ contactEmail }, { merge: true });
  }
}

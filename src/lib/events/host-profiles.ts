import "server-only";

import { getFirestore } from "firebase-admin/firestore";
import { getFirebaseAdminApp } from "@/lib/firebase/admin";

export class HostProfiles {
  private readonly hosts;

  constructor(private readonly db = getFirestore(getFirebaseAdminApp())) {
    this.hosts = db.collection("hostAccounts");
  }

  async readOwn(uid: string): Promise<{ displayName: string | null } | null> {
    const host = await this.hosts.doc(uid).get();
    if (!host.exists) return null;

    const displayName: unknown = host.get("displayName");
    return { displayName: typeof displayName === "string" ? displayName.trim() || null : null };
  }

  async updateDisplayName(uid: string, displayName: string): Promise<{ displayName: string } | null> {
    const host = this.hosts.doc(uid);
    return this.db.runTransaction(async (transaction) => {
      if (!(await transaction.get(host)).exists) return null;

      transaction.update(host, { displayName });
      return { displayName };
    });
  }
}

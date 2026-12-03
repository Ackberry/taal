import "server-only";

import { getFirestore } from "firebase-admin/firestore";
import { getFirebaseAdminApp } from "@/lib/firebase/admin";
import { projectEventListingCards } from "./event-listings";
import { isHostProfileId, readHostDisplayName } from "./host-profile-record";

export class HostProfiles {
  private readonly hosts;

  constructor(private readonly db = getFirestore(getFirebaseAdminApp())) {
    this.hosts = db.collection("hostAccounts");
  }

  async readOwn(uid: string): Promise<{ displayName: string | null; profileId: string | null } | null> {
    const host = await this.hosts.doc(uid).get();
    if (!host.exists) return null;

    const profileId: unknown = host.get("profileId");
    return {
      displayName: readHostDisplayName(host.get("displayName")),
      profileId: isHostProfileId(profileId) ? profileId : null,
    };
  }

  async read(profileId: string, viewer: { uid: string } | null) {
    if (!viewer || !isHostProfileId(profileId)) return null;

    return this.db.runTransaction(async (transaction) => {
      const matches = await transaction.get(this.hosts.where("profileId", "==", profileId).limit(2));
      if (matches.size !== 1) return null;

      const [host] = matches.docs;
      const events = this.db.collection("events").where("ownerUid", "==", host.id).where("listed", "==", true);
      return {
        displayName: readHostDisplayName(host.get("displayName")),
        cards: await projectEventListingCards(transaction, events, viewer.uid),
      };
    }, { readOnly: true });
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

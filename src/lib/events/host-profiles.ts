import "server-only";

import { getFirestore, Timestamp, type DocumentReference, type Transaction } from "firebase-admin/firestore";
import { getFirebaseAdminApp } from "@/lib/firebase/admin";
import { projectEventListingCards } from "./event-listings";
import { isHostProfileId, readHostDisplayName } from "./host-profile-record";

export type ProfileAnnouncement = { id: string; text: string; publishedAt: string };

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
      const host = await this.findApprovedHost(transaction, profileId);
      if (!host) return null;

      const events = this.db.collection("events").where("ownerUid", "==", host.id).where("listed", "==", true);
      const [cards, announcements] = await Promise.all([
        projectEventListingCards(transaction, events, viewer.uid),
        this.listAnnouncements(transaction, host.ref),
      ]);
      return {
        displayName: readHostDisplayName(host.get("displayName")),
        cards,
        announcements,
        canPublishAnnouncement: host.id === viewer.uid,
      };
    }, { readOnly: true });
  }

  async readAnnouncements(profileId: string, viewer: { uid: string } | null): Promise<ProfileAnnouncement[] | null> {
    if (!viewer || !isHostProfileId(profileId)) return null;

    return this.db.runTransaction(async (transaction) => {
      const host = await this.findApprovedHost(transaction, profileId);
      if (!host) return null;

      return this.listAnnouncements(transaction, host.ref);
    }, { readOnly: true });
  }

  async publishAnnouncement(profileId: string, uid: string, text: string): Promise<ProfileAnnouncement | null> {
    if (!isHostProfileId(profileId)) return null;

    return this.db.runTransaction(async (transaction) => {
      const host = await this.findApprovedHost(transaction, profileId);
      if (!host || host.id !== uid) return null;

      const post = host.ref.collection("profileAnnouncements").doc();
      const publishedAt = Timestamp.now();
      transaction.create(post, { text, publishedAt });
      return { id: post.id, text, publishedAt: publishedAt.toDate().toISOString() };
    });
  }

  private async listAnnouncements(transaction: Transaction, host: DocumentReference): Promise<ProfileAnnouncement[]> {
    const query = host.collection("profileAnnouncements").orderBy("publishedAt", "desc");
    const results = await transaction.get(query);
    const announcements: ProfileAnnouncement[] = [];
    for (const post of results.docs) {
      const text: unknown = post.get("text");
      const publishedAt: unknown = post.get("publishedAt");
      if (typeof text === "string" && publishedAt instanceof Timestamp) {
        announcements.push({ id: post.id, text, publishedAt: publishedAt.toDate().toISOString() });
      }
    }
    return announcements;
  }

  private async findApprovedHost(transaction: Transaction, profileId: string) {
    const matches = await transaction.get(this.hosts.where("profileId", "==", profileId).limit(2));
    return matches.size === 1 ? matches.docs[0] : null;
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

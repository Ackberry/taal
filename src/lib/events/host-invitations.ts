import "server-only";

import { createHash, randomBytes, randomUUID } from "node:crypto";
import { FieldValue, getFirestore, Timestamp } from "firebase-admin/firestore";
import { getFirebaseAdminApp } from "@/lib/firebase/admin";
import { isHostInvitationIssuanceEnabled } from "./host-invitation-rollout";
import { isHostInvitationId, normalizeHostInviteEmail, type HostInvitationView } from "./host-invitation-input";

const invitationDurationMs = 7 * 24 * 60 * 60_000;

export type HostInvitation = {
  email: string;
  tokenHash: string;
  expiresAt: Timestamp;
  acceptedAt?: Timestamp;
  revokedAt?: Timestamp;
};

export function hashHostInvitationValue(value: string) {
  return createHash("sha256").update(value).digest("hex");
}

export function isProjectOwner(uid: string) {
  return Boolean(process.env.TAAL_PROJECT_OWNER_UID && uid === process.env.TAAL_PROJECT_OWNER_UID);
}

function summarize(id: string, invitation: HostInvitation): HostInvitationView {
  return {
    id,
    email: invitation.email,
    expiresAt: invitation.expiresAt.toDate().toISOString(),
    status: invitation.acceptedAt ? "accepted" : invitation.revokedAt ? "revoked" : "pending",
  };
}

export class HostInvitations {
  private readonly invitations;

  constructor(private readonly db = getFirestore(getFirebaseAdminApp())) {
    this.invitations = db.collection("hostInvitations");
  }

  async list(uid: string) {
    if (!isProjectOwner(uid)) return null;
    const rows = await this.invitations.where("expiresAt", ">", Timestamp.now()).orderBy("expiresAt", "desc").get();
    return rows.docs.map((doc) => summarize(doc.id, doc.data() as HostInvitation));
  }

  async issue(uid: string, address: unknown) {
    const email = normalizeHostInviteEmail(address);
    if (!isProjectOwner(uid) || !isHostInvitationIssuanceEnabled() || !email) return null;

    const invitation = this.invitations.doc(randomUUID());
    const recipient = this.db.collection("hostInvitationRecipients").doc(hashHostInvitationValue(email));
    const job = this.db.collection("emailDeliveries").doc(`host-invite-${invitation.id}`);
    const token = randomBytes(32).toString("base64url");
    return this.db.runTransaction(async (transaction) => {
      const now = Date.now();
      const existingId: unknown = (await transaction.get(recipient)).get("invitationId");
      if (isHostInvitationId(existingId)) {
        const previous = (await transaction.get(this.invitations.doc(existingId))).data() as HostInvitation | undefined;
        if (previous && !previous.acceptedAt && !previous.revokedAt && previous.expiresAt.toMillis() > now) {
          return { created: false, invitation: summarize(existingId, previous) };
        }
      }

      const record = {
        email, tokenHash: hashHostInvitationValue(token), expiresAt: Timestamp.fromMillis(now + invitationDurationMs),
      };
      transaction.create(invitation, { ...record, createdAt: FieldValue.serverTimestamp(), issuedByUid: uid });
      transaction.set(recipient, { invitationId: invitation.id });
      transaction.create(job, {
        kind: "host-invite", priority: 0, state: "queued", invitationId: invitation.id, token,
        readyWindow: "0000-00-00", createdAt: FieldValue.serverTimestamp(),
      });
      return { created: true, invitation: summarize(invitation.id, record) };
    });
  }

  async revoke(uid: string, id: unknown) {
    if (!isProjectOwner(uid) || !isHostInvitationId(id)) return false;
    const invitation = this.invitations.doc(id);
    const job = this.db.collection("emailDeliveries").doc(`host-invite-${id}`);
    return this.db.runTransaction(async (transaction) => {
      const [doc, queued] = await transaction.getAll(invitation, job);
      const record = doc.data() as HostInvitation | undefined;
      if (!record || record.acceptedAt || record.expiresAt.toMillis() <= Date.now()) return false;
      if (record.revokedAt) return true;

      transaction.update(invitation, { revokedAt: FieldValue.serverTimestamp() });
      if (queued.get("state") === "queued") {
        transaction.update(job, {
          token: FieldValue.delete(), state: "skipped", reason: "invitation_revoked", finishedAt: FieldValue.serverTimestamp(),
        });
      }
      return true;
    });
  }
}

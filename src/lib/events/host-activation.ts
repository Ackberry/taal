import "server-only";

import { randomUUID, timingSafeEqual } from "node:crypto";
import { FieldValue, getFirestore } from "firebase-admin/firestore";
import type { VerifiedSession } from "@/lib/auth/session";
import { getFirebaseAdminApp } from "@/lib/firebase/admin";
import { normalizeHostInviteEmail, parseHostInvitationLink } from "./host-invitation-input";
import { hashHostInvitationValue, type HostInvitation } from "./host-invitations";
import { isHostProfileId } from "./host-profile-record";

function isLive(invitation: HostInvitation | undefined, token: string): invitation is HostInvitation {
  return !!invitation && !invitation.revokedAt && !invitation.acceptedAt &&
    invitation.expiresAt.toMillis() > Date.now() && /^[0-9a-f]{64}$/.test(invitation.tokenHash) &&
    timingSafeEqual(Buffer.from(invitation.tokenHash, "hex"), Buffer.from(hashHostInvitationValue(token), "hex"));
}

export class HostActivation {
  constructor(private readonly db = getFirestore(getFirebaseAdminApp())) {}

  async isAvailable(segment: string, session: VerifiedSession | null) {
    const link = parseHostInvitationLink(segment);
    if (!link) return false;
    const invitation = (await this.db.collection("hostInvitations").doc(link.id).get()).data() as HostInvitation | undefined;
    return isLive(invitation, link.token) && (!session || invitation.email === normalizeHostInviteEmail(session.googleEmail));
  }

  async accept(segment: string, session: VerifiedSession) {
    const link = parseHostInvitationLink(segment);
    const email = normalizeHostInviteEmail(session.googleEmail);
    if (!link || !email) return false;

    const invitationRef = this.db.collection("hostInvitations").doc(link.id);
    const accountRef = this.db.collection("hostAccounts").doc(session.uid);
    const generatedProfileId = randomUUID();
    return this.db.runTransaction(async (transaction) => {
      const [inviteDoc, hostDoc] = await transaction.getAll(invitationRef, accountRef);
      const invite = inviteDoc.data() as HostInvitation | undefined;
      if (!isLive(invite, link.token) || invite.email !== email) return false;

      const existingProfile = hostDoc.get("profileId");
      transaction.set(accountRef, {
        approvedAt: hostDoc.get("approvedAt") ?? FieldValue.serverTimestamp(),
        profileId: isHostProfileId(existingProfile) ? existingProfile : generatedProfileId,
      }, { merge: true });
      transaction.update(invitationRef, { acceptedAt: FieldValue.serverTimestamp(), acceptedByUid: session.uid });
      return true;
    });
  }
}

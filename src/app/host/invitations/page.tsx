import type { Metadata } from "next";
import Link from "next/link";
import { notFound, redirect } from "next/navigation";
import { signInHref } from "@/lib/auth/return-path";
import { getCurrentSession } from "@/lib/auth/session";
import { isHostInvitationIssuanceEnabled } from "@/lib/events/host-invitation-rollout";
import { HostInvitations } from "@/lib/events/host-invitations";
import HostInvitationManager from "./host-invitation-manager";

export const runtime = "nodejs";
export const dynamic = "force-dynamic";

export const metadata: Metadata = { title: "Host invitations" };

export default async function HostInvitationsPage() {
  const session = await getCurrentSession();
  if (!session) redirect(signInHref("/host/invitations"));
  const invitations = await new HostInvitations().list(session.uid);
  if (!invitations) notFound();

  return (
    <main className="page invite-page">
      <p><Link className="text-button" href="/account">Back to account</Link></p>
      <h1>Host invitations</h1>
      <HostInvitationManager initialInvitations={invitations} issuanceEnabled={isHostInvitationIssuanceEnabled()} />
    </main>
  );
}

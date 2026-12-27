import type { Metadata } from "next";
import Link from "next/link";
import { notFound, redirect } from "next/navigation";
import { signInHref } from "@/lib/auth/return-path";
import { getCurrentSession } from "@/lib/auth/session";
import { HostEventBlocks } from "@/lib/events/host-event-blocks";
import BlockedGuestList from "./blocked-guest-list";

export const runtime = "nodejs";

export const metadata: Metadata = { title: "Blocked accounts" };

export default async function EventBlocksPage({ params }: PageProps<"/host/events/[eventId]/blocks">) {
  const { eventId } = await params;
  const session = await getCurrentSession();
  if (!session) redirect(signInHref(`/host/events/${encodeURIComponent(eventId)}/blocks`));
  const view = await new HostEventBlocks().list(eventId, session.uid);
  if (!view) notFound();

  return (
    <main className="page invite-page host-events-page">
      <Link href="/host/events">Back to host events</Link>
      <h1>Blocked accounts</h1>
      <p className="invite-event-name">{view.name}</p>
      <p>
        Removed guests are blocked from this event. Clearing a block lets the account redeem a live invite
        and RSVP again. It does not restore their membership or RSVP.
      </p>
      <BlockedGuestList eventId={eventId} blockedGuests={view.blockedGuests} />
    </main>
  );
}

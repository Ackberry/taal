import type { Metadata } from "next";
import Link from "next/link";
import { notFound, redirect } from "next/navigation";
import { signInHref } from "@/lib/auth/return-path";
import { getCurrentSession } from "@/lib/auth/session";
import { readEventView } from "@/lib/events/event-access";
import EventMediaManager from "./event-media-manager";

export const runtime = "nodejs";

export const metadata: Metadata = { title: "Manage event images" };

export default async function HostEventMediaPage({ params }: PageProps<"/host/events/[eventId]/media">) {
  const { eventId } = await params;
  const session = await getCurrentSession();
  if (!session) redirect(signInHref(`/host/events/${encodeURIComponent(eventId)}/media`));
  // The owner and guests with the editing grant manage images. The upload and removal routes check again.
  const event = await readEventView(eventId, session.uid);
  const owner = event?.role === "host";
  if (!event || !("details" in event) || !(owner || (event.role === "guest" && event.canEditDetails))) notFound();

  return (
    <main className="page invite-page host-events-page">
      <nav className="invite-actions" aria-label="Event navigation">
        {owner && <Link href="/host/events">Back to host events</Link>}
        <Link href={`/events/${eventId}`}>View event</Link>
      </nav>
      <h1>Manage event images</h1>
      <p className="invite-event-name">{event.name}</p>
      <EventMediaManager eventId={eventId} photo={event.photo} references={event.details.referenceImages ?? []} />
    </main>
  );
}

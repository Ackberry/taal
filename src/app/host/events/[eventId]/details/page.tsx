import type { Metadata } from "next";
import Link from "next/link";
import { notFound, redirect } from "next/navigation";
import { signInHref } from "@/lib/auth/return-path";
import { getCurrentSession } from "@/lib/auth/session";
import { HostEventDetails } from "@/lib/events/host-event-details";
import EditEventDetailsForm from "./edit-event-details-form";

export const runtime = "nodejs";

export const metadata: Metadata = { title: "Edit event details" };

export default async function EditEventDetailsPage({ params }: PageProps<"/host/events/[eventId]/details">) {
  const { eventId } = await params;
  const session = await getCurrentSession();
  if (!session) redirect(signInHref(`/host/events/${encodeURIComponent(eventId)}/details`));
  const editable = await new HostEventDetails().read(eventId, session.uid);
  if (!editable) notFound();

  return (
    <main className="page invite-page host-events-page">
      <nav className="invite-actions" aria-label="Event navigation">
        {editable.role === "owner" && <Link href="/host/events">Back to host events</Link>}
        <Link href={`/events/${eventId}`}>View event</Link>
      </nav>
      <h1>Edit event details</h1>
      <EditEventDetailsForm eventId={eventId} initialDetails={editable.details} />
    </main>
  );
}

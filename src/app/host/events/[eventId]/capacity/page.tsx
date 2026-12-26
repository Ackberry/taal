import type { Metadata } from "next";
import Link from "next/link";
import { notFound, redirect } from "next/navigation";
import { signInHref } from "@/lib/auth/return-path";
import { getCurrentSession } from "@/lib/auth/session";
import { HostEventCapacity } from "@/lib/events/host-event-capacity";
import ConfirmEventGuestForm from "./confirm-event-guest-form";
import EventGuestRoster from "./event-guest-roster";
import EditEventCapacityForm from "./edit-event-capacity-form";

export const runtime = "nodejs";

export const metadata: Metadata = { title: "Guests and capacity" };

export default async function EditEventCapacityPage({ params }: PageProps<"/host/events/[eventId]/capacity">) {
  const { eventId } = await params;
  const session = await getCurrentSession();
  if (!session) redirect(signInHref(`/host/events/${encodeURIComponent(eventId)}/capacity`));
  const event = await new HostEventCapacity().read(eventId, session.uid);
  if (!event) notFound();

  const confirmedGuests = event.guests.filter(({ rsvpStatus }) => rsvpStatus === "confirmed");
  const waitlistedCount = event.guests.filter(({ rsvpStatus }) => rsvpStatus === "waitlisted").length;

  return (
    <main className="page invite-page host-events-page">
      <Link href="/host/events">Back to host events</Link>
      <h1>Guests and capacity</h1>
      <p className="invite-event-name">{event.name}</p>
      <ConfirmEventGuestForm eventId={eventId} />
      <EventGuestRoster eventId={eventId} guests={event.guests} />
      <EditEventCapacityForm eventId={eventId} savedCapacity={event.capacity}
        confirmedGuests={confirmedGuests} waitlistedCount={waitlistedCount} />
    </main>
  );
}

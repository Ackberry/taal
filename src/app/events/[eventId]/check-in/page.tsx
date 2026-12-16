import Link from "next/link";
import { notFound } from "next/navigation";
import SignInForm from "@/app/auth/sign-in-form";
import { getCurrentSession } from "@/lib/auth/session";
import { EventCheckIn } from "@/lib/events/event-check-in";
import { isEventId } from "@/lib/events/event-record";
import { HostEventCapacity } from "@/lib/events/host-event-capacity";
import ScanPass from "./scan-pass";
import ScannerPermissions from "./scanner-permissions";

export const runtime = "nodejs";
export const dynamic = "force-dynamic";

export default async function EventCheckInPage({ params }: PageProps<"/events/[eventId]/check-in">) {
  const { eventId } = await params;
  if (!isEventId(eventId)) notFound();

  const session = await getCurrentSession();
  if (!session) {
    return (
      <main className="page">
        <h1>Sign in for event check-in</h1>
        <SignInForm returnPath={`/events/${eventId}/check-in`} />
      </main>
    );
  }

  const scanner = await new EventCheckIn().readScanner(eventId, session.uid);
  if (!scanner) notFound();
  const hostView = scanner.role === "host" ? await new HostEventCapacity().read(eventId, session.uid) : null;

  return (
    <main className="page event-page">
      <Link className="text-button" href={`/events/${eventId}`}>Back to event</Link>
      <h1>Check in guests</h1>
      <p>{scanner.name}</p>
      <ScanPass eventId={eventId} />
      {hostView && <ScannerPermissions eventId={eventId} guests={hostView.confirmedGuests} />}
    </main>
  );
}

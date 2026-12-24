import Link from "next/link";
import { notFound, redirect } from "next/navigation";
import { getCurrentSession } from "@/lib/auth/session";
import { HostSongRequests } from "@/lib/events/host-song-requests";
import SongRequestReview from "./song-request-review";
import SongRequestAvailabilityControl from "./song-request-availability-control";

export const runtime = "nodejs";

export default async function HostSongRequestsPage({ params }: PageProps<"/host/events/[eventId]/song-requests">) {
  const session = await getCurrentSession();
  if (!session) redirect("/");

  const { eventId } = await params;
  const review = await new HostSongRequests().review(eventId, session.uid);
  if (!review) notFound();

  return (
    <main className="page invite-page host-events-page">
      <nav className="invite-actions" aria-label="Event navigation">
        <Link href="/host/events">Back to host events</Link>
        <Link href={`/events/${eventId}`}>View event</Link>
      </nav>
      <h1>Song requests</h1>
      {/* Remount on refresh so the control shows the saved state, for example after a scheduled close. */}
      <SongRequestAvailabilityControl key={JSON.stringify(review.availability)} eventId={eventId} initial={review.availability} />
      <SongRequestReview eventId={eventId} pending={review.pending} linked={review.linked} />
    </main>
  );
}

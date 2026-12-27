import type { Metadata } from "next";
import Link from "next/link";
import { notFound, redirect } from "next/navigation";
import { signInHref } from "@/lib/auth/return-path";
import { getCurrentSession } from "@/lib/auth/session";
import { HostSongRequests } from "@/lib/events/host-song-requests";
import SongRequestReview from "./pending-track-list";

export const runtime = "nodejs";

export const metadata: Metadata = { title: "Review song requests" };

export default async function SongRequestReviewPage({ params }: PageProps<"/host/events/[eventId]/song-requests/review">) {
  const { eventId } = await params;
  const session = await getCurrentSession();
  if (!session) redirect(signInHref(`/host/events/${encodeURIComponent(eventId)}/song-requests/review`));
  const review = await new HostSongRequests().review(eventId, session.uid);
  if (!review) notFound();

  return (
    <main className="page invite-page host-events-page">
      <nav className="invite-actions" aria-label="Event navigation">
        <Link href="/host/events">Back to host events</Link>
        <Link href={`/host/events/${eventId}/spotify-playlist`} prefetch={false}>Manage Spotify playlist</Link>
      </nav>
      <h1>Review song requests</h1>
      <p className="invite-event-name">{review.eventName}</p>
      {review.status === "tracklist_sync_required" ? (
        <p>Sync the linked playlist to see which tracks are pending.</p>
      ) : (
        <SongRequestReview key={eventId} eventId={eventId} pending={review.tracks} linked={review.linked} />
      )}
    </main>
  );
}

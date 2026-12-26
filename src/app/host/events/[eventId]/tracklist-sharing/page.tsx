import type { Metadata } from "next";
import Link from "next/link";
import { notFound, redirect } from "next/navigation";
import { signInHref } from "@/lib/auth/return-path";
import { getCurrentSession } from "@/lib/auth/session";
import { HostTracklistSharing } from "@/lib/events/event-tracklist-sharing";
import TracklistSharingForm from "./tracklist-sharing-form";

export const runtime = "nodejs";

export const metadata: Metadata = { title: "Share the tracklist" };

export default async function TracklistSharingPage({ params }: PageProps<"/host/events/[eventId]/tracklist-sharing">) {
  const { eventId } = await params;
  const session = await getCurrentSession();
  if (!session) redirect(signInHref(`/host/events/${encodeURIComponent(eventId)}/tracklist-sharing`));
  const view = await new HostTracklistSharing().read(eventId, session.uid);
  if (!view) notFound();

  return (
    <main className="page invite-page host-events-page">
      <nav className="invite-actions" aria-label="Event navigation">
        <Link href="/host/events">Back to host events</Link>
        <Link href={`/host/events/${eventId}/spotify-playlist`}>Manage Spotify playlist</Link>
      </nav>
      <h1>Share the tracklist</h1>
      <p className="invite-event-name">{view.name}</p>
      <p>
        Shared guests see the synced tracklist and the Spotify playlist link on the event page. They never see
        who requested a song.
      </p>
      <TracklistSharingForm eventId={eventId} initialMode={view.mode} confirmedGuests={view.confirmedGuests} />
    </main>
  );
}

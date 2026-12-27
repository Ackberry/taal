import type { Metadata } from "next";
import Link from "next/link";
import { notFound, redirect } from "next/navigation";
import { signInHref } from "@/lib/auth/return-path";
import { getCurrentSession } from "@/lib/auth/session";
import { HostSongRequests } from "@/lib/events/host-song-requests";
import SongRequestAvailabilityControl from "./song-request-availability-control";

export const runtime = "nodejs";

export const metadata: Metadata = { title: "Song request settings" };

export default async function HostSongRequestsPage({ params }: PageProps<"/host/events/[eventId]/song-requests">) {
  const { eventId } = await params;
  const session = await getCurrentSession();
  if (!session) redirect(signInHref(`/host/events/${encodeURIComponent(eventId)}/song-requests`));
  const list = await new HostSongRequests().list(eventId, session.uid);
  if (!list) notFound();

  return (
    <main className="page invite-page host-events-page">
      <nav className="invite-actions" aria-label="Event navigation">
        <Link href="/host/events">Back to host events</Link>
        <Link href={`/events/${eventId}`}>View event</Link>
        <Link href={`/host/events/${eventId}/song-requests/review`}>Review song requests</Link>
      </nav>
      <h1>Song requests</h1>
      {/* Remount on refresh so the control shows the saved state, for example after a scheduled close. */}
      <SongRequestAvailabilityControl key={JSON.stringify(list.availability)} eventId={eventId} initial={list.availability} />
      <section className="stack invite-panel" aria-labelledby="song-request-list-title">
        <h2 id="song-request-list-title">Requests</h2>
        {list.requests.length ? (
          <ul className="stack song-request-list">
            {list.requests.map(({ id, name, track, createdAt }) => (
              <li key={id}>
                <p>
                  <a href={track.url} target="_blank" rel="noopener noreferrer">{track.name} (new tab)</a>
                  {track.artists.length ? ` · ${track.artists.join(", ")}` : ""}
                </p>
                <p className="invite-meta">
                  Requested by {name} · <time dateTime={createdAt}>{new Date(createdAt).toUTCString()}</time>
                </p>
              </li>
            ))}
          </ul>
        ) : (
          <p className="invite-meta">No song requests yet.</p>
        )}
        {list.truncated && <p className="invite-meta">Showing the first {list.requests.length} requests.</p>}
      </section>
    </main>
  );
}

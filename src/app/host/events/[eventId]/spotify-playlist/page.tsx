import type { Metadata } from "next";
import Link from "next/link";
import { notFound, redirect } from "next/navigation";
import { signInHref } from "@/lib/auth/return-path";
import { getCurrentSession } from "@/lib/auth/session";
import { spotifyPlaylistWarning } from "@/lib/events/event-playlist-feedback";
import { EventPlaylistUnavailable, HostEventPlaylist } from "@/lib/events/host-event-playlist";
import { TrackRequestCounts } from "@/lib/events/track-request-counts";
import { getAppOrigin } from "@/lib/http/same-origin";
import { getSpotifyConfig } from "@/lib/spotify/client";
import { SpotifyConnectionError } from "@/lib/spotify/connections";
import SpotifyPlaylistPicker from "./spotify-playlist-picker";

export const runtime = "nodejs";

export const metadata: Metadata = { title: "Spotify playlist" };

/** Request counts for tracks on the playlist, keyed by Spotify track ID. A failed read shows no counts. */
async function readPlaylistRequestCounts(eventId: string, uid: string): Promise<Record<string, number>> {
  try {
    const counts = await new TrackRequestCounts().read(eventId, uid);
    return Object.fromEntries(counts?.onPlaylist.map(({ trackId, requestCount }) => [trackId, requestCount]) ?? []);
  } catch {
    console.error("Taal could not count song requests for the playlist page.");
    return {};
  }
}

export default async function SpotifyPlaylistPage({ params }: PageProps<"/host/events/[eventId]/spotify-playlist">) {
  const { eventId } = await params;
  const signInUrl = signInHref(`/host/events/${encodeURIComponent(eventId)}/spotify-playlist`);
  const session = await getCurrentSession();
  if (!session) redirect(signInUrl);
  const origin = getAppOrigin();
  const config = origin ? getSpotifyConfig(origin) : null;
  const { eventName, savedPlaylist, tracklist, choices, warning } = await new HostEventPlaylist(config)
    .read(eventId, session)
    .catch((error: unknown) => {
      if (error instanceof EventPlaylistUnavailable) notFound();
      if (error instanceof SpotifyConnectionError) {
        if (error.code === "sign_in_required") redirect(signInUrl);
        if (error.code === "host_approval_required") notFound();
      }
      throw error;
    });
  const requestCounts = await readPlaylistRequestCounts(eventId, session.uid);

  return (
    <main className="page invite-page host-events-page">
      <nav className="invite-actions" aria-label="Event navigation">
        <Link href="/host/events">Back to host events</Link>
        <Link href={`/events/${eventId}`}>View event</Link>
        <Link href={`/host/events/${eventId}/song-requests/review#linked-tracks`}>Review song requests</Link>
        <Link href={`/host/events/${eventId}/tracklist-sharing`}>Share the tracklist</Link>
      </nav>
      <h1>Spotify playlist</h1>
      <p className="invite-event-name">{eventName}</p>
      <SpotifyPlaylistPicker
        eventId={eventId}
        initial={{ savedPlaylist, tracklist, choices, warning: spotifyPlaylistWarning(warning) }}
        initialRequestCounts={requestCounts}
      />
    </main>
  );
}

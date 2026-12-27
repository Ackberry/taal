import type { Metadata } from "next";
import Link from "next/link";
import { notFound, redirect } from "next/navigation";
import SignInForm from "@/app/auth/sign-in-form";
import { signInHref } from "@/lib/auth/return-path";
import { getCurrentSession } from "@/lib/auth/session";
import { HostEventError, HostEvents } from "@/lib/events/host-events";
import { SpotifyConnectionError, SpotifyConnections } from "@/lib/spotify/connections";
import CreateEventForm from "./create-event-form";
import DeleteEventControl from "./delete-event-control";
import EventListingControl from "./event-listing-control";
import EventStartTime from "./event-start-time";
import SpotifyConnectionControl from "./spotify-connection-control";

export const runtime = "nodejs";

export const metadata: Metadata = { title: "Host events" };

function spotifyRecoveryMessage(outcome: string | string[] | undefined) {
  switch (outcome) {
    case "authorization_denied":
      return "Spotify access was declined. Start again and allow access when Spotify asks.";
    case "account_unavailable":
      return "Spotify rejected this account. Use your allowlisted Spotify account or ask the pilot owner to check your access.";
    case "invalid_attempt":
      return "This Spotify authorization expired or was already used. Start again from this page.";
    case "sign_in_required":
      return "Your Taal session ended during authorization. Start again now that you’re signed in.";
    case "authorization_failed":
      return "Spotify couldn’t authorize the connection. Try again.";
    case "spotify_unavailable":
      return "Spotify connection is temporarily unavailable. Try again later.";
    default:
      return undefined;
  }
}

export default async function HostEventsPage({ searchParams }: PageProps<"/host/events">) {
  const { spotify } = await searchParams;
  const session = await getCurrentSession();
  if (!session) {
    if (spotify !== "sign_in_required") redirect(signInHref("/host/events"));
    return (
      <main className="page">
        <h1>Sign in to Taal</h1>
        <p>Sign in again, then restart the Spotify connection from your host dashboard.</p>
        <SignInForm returnPath="/host/events" />
      </main>
    );
  }

  const events = await new HostEvents().list(session.uid).catch((error: unknown) => {
    if (error instanceof HostEventError && error.code === "host_approval_required") notFound();
    throw error;
  });

  const connected = await new SpotifyConnections().isConnected(session).catch((error: unknown) => {
    if (error instanceof SpotifyConnectionError) {
      if (error.code === "sign_in_required") redirect("/host/events?spotify=sign_in_required");
      if (error.code === "host_approval_required") notFound();
    }
    return null;
  });

  return (
    <main className="page invite-page host-events-page">
      <Link href="/account">Back to account</Link>
      <h1>Host events</h1>
      <section className="invite-panel host-spotify-panel" aria-labelledby="host-spotify-title">
        <h2 id="host-spotify-title">Spotify</h2>
        {connected === null ? (
          <p role="status">Couldn’t check Spotify connection status. <Link href="/host/events">Reload the dashboard</Link>.</p>
        ) : (
          <SpotifyConnectionControl connected={connected} recoveryMessage={spotifyRecoveryMessage(spotify)} />
        )}
      </section>
      <CreateEventForm />

      <section aria-labelledby="host-event-list-title">
        <h2 id="host-event-list-title" tabIndex={-1}>Your events</h2>
        {events.length === 0 ? <p>You haven’t created any events yet.</p> : (
          <ul className="stack invite-list">
            {events.map(({ eventId, name, startAt, capacity, listed, featuredArtists }) => (
              <li key={eventId} className="stack invite-panel">
                <h3>{name}</h3>
                <p className="invite-meta">
                  {startAt ? <EventStartTime startAt={startAt} /> : "Start time TBA"}
                  {" · "}{capacity === null ? "Unlimited RSVPs" : `RSVP capacity ${capacity}`}
                </p>
                <div className="invite-actions">
                  <Link href={`/host/events/${eventId}/details`} aria-label={`Edit details for ${name}`}>
                    Edit details
                  </Link>
                  <Link href={`/host/events/${eventId}/schedule`} aria-label={`Edit start for ${name}`}>
                    Edit start
                  </Link>
                  <Link href={`/host/events/${eventId}/capacity`} aria-label={`Manage guests and capacity for ${name}`}>
                    Manage guests and capacity
                  </Link>
                  <Link href={`/host/events/${eventId}/blocks`} aria-label={`Manage blocked accounts for ${name}`}>
                    Manage blocked accounts
                  </Link>
                  <Link href={`/host/events/${eventId}/song-requests/review`}
                    aria-label={`Review song requests for ${name}`} prefetch={false}>
                    Review song requests
                  </Link>
                  <Link href={`/host/events/${eventId}/media`} aria-label={`Manage images for ${name}`}>
                    Manage images
                  </Link>
                  <Link href={`/host/events/${eventId}/invites`} aria-label={`Manage guest invites for ${name}`}>
                    Manage guest invites
                  </Link>
                  <Link href={`/host/events/${eventId}/spotify-playlist`} aria-label={`Manage Spotify playlist for ${name}`} prefetch={false}>
                    Manage Spotify playlist
                  </Link>
                  <Link href={`/host/events/${eventId}/song-requests`} aria-label={`Manage song requests for ${name}`}>
                    Manage song requests
                  </Link>
                </div>
                <EventListingControl eventId={eventId} name={name} initialListed={listed}
                  initialFeaturedArtists={featuredArtists} />
                <DeleteEventControl eventId={eventId} name={name} />
              </li>
            ))}
          </ul>
        )}
      </section>
    </main>
  );
}

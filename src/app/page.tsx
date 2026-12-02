import Link from "next/link";
import SignInForm from "@/app/auth/sign-in-form";
import EventMediaImage from "@/app/event-media-image";
import { getCurrentSession } from "@/lib/auth/session";
import { readEventListingCards } from "@/lib/events/event-listings";

export const runtime = "nodejs";
export const dynamic = "force-dynamic";

export default async function HomePage() {
  const session = await getCurrentSession();
  if (!session) {
    return (
      <main className="page">
        <h1>Sign in to Taal</h1>
        <SignInForm returnPath="/" />
      </main>
    );
  }

  const cards = await readEventListingCards(session);
  return (
    <main className="page discovery-page">
      <header className="discovery-header">
        <h1>Discover events</h1>
        <Link href="/account">Your account</Link>
      </header>
      {cards.length === 0 ? <p>No events are listed right now.</p> : (
        <ul className="event-listings">
          {cards.map(({ listing: { eventId, name, banner, hostDisplayName }, locked }) => (
            <li key={eventId}>
              <Link className="event-listing" href={`/events/${eventId}`} prefetch={false}>
                {banner && <EventMediaImage eventId={eventId} image={banner} />}
                <div className="event-listing-copy">
                  <h2>{name}</h2>
                  {hostDisplayName && <p>Hosted by {hostDisplayName}</p>}
                  {locked && <p>Locked · Invitation required</p>}
                </div>
              </Link>
            </li>
          ))}
        </ul>
      )}
    </main>
  );
}

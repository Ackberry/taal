import Link from "next/link";
import EventMediaImage from "@/app/event-media-image";
import ListedEventHost from "@/app/listed-event-host";
import type { EventListingCard } from "@/lib/events/event-listings";

export default function EventListingCards({ cards, showHost = true }: {
  cards: EventListingCard[];
  showHost?: boolean;
}) {
  if (cards.length === 0) return <p>No events are listed right now.</p>;

  return (
    <ul className="event-listings">
      {cards.map(({ listing: { eventId, name, banner, hostDisplayName, hostProfileId, featuredArtists }, locked }) => (
        <li key={eventId} className="event-listing">
          <Link className="event-listing-link" href={`/events/${eventId}`} prefetch={false}>
            {banner && <EventMediaImage eventId={eventId} image={banner} />}
            <div className="event-listing-copy">
              <h2>{name}</h2>
              {locked && <p>Locked · Invitation required</p>}
              {featuredArtists && <p className="featured-artists"><strong>Featured artists</strong> {featuredArtists.join(" · ")}</p>}
            </div>
          </Link>
          {showHost && (hostDisplayName || hostProfileId) && (
            <div className="event-listing-host">
              <ListedEventHost hostDisplayName={hostDisplayName} hostProfileId={hostProfileId} />
            </div>
          )}
        </li>
      ))}
    </ul>
  );
}

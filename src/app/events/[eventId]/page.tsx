import { notFound } from "next/navigation";
import ContactEmailForm from "@/app/auth/contact-email-form";
import SignInForm from "@/app/auth/sign-in-form";
import EventMediaImage, { eventImageUrl } from "@/app/event-media-image";
import ListedEventHost from "@/app/listed-event-host";
import { GuestContacts } from "@/lib/auth/guest-contacts";
import { getCurrentSession } from "@/lib/auth/session";
import { readEventView } from "@/lib/events/event-access";
import { EventAnnouncements, eventBoardReadLimit, type EventBoardReadResult } from "@/lib/events/event-announcements";
import { privateDetailFields, privateDetailKeys } from "@/lib/events/event-details-input";
import { isEventId } from "@/lib/events/event-record";
import PublishEventAnnouncementForm from "./publish-event-announcement-form";
import RsvpSection from "./rsvp-section";
import SharedTracklistSection from "./shared-tracklist-section";
import TrackSearchSection from "./track-search-section";

export const runtime = "nodejs";
export const dynamic = "force-dynamic";

const timeFormat = new Intl.DateTimeFormat("en-US", {
  dateStyle: "long", timeStyle: "short", timeZone: "UTC",
});

const announcementDate = new Intl.DateTimeFormat("en-US", { dateStyle: "medium", timeStyle: "short", timeZone: "UTC" });

async function readAnnouncementBoard(eventId: string, uid: string): Promise<EventBoardReadResult | null> {
  try {
    return await new EventAnnouncements().read(eventId, uid);
  } catch {
    console.error("Taal could not read event announcements for the event page.");
    return null;
  }
}

function AnnouncementBoard({ eventId, board }: { eventId: string; board: EventBoardReadResult | null }) {
  if (board && board.status !== "allowed") return null;

  return (
    <section className="event-announcements stack" aria-labelledby="event-announcements-heading">
      <h2 id="event-announcements-heading">Announcements</h2>
      {!board ? <p>Couldn’t load announcements. Try again later.</p> : (
        <>
          {board.canPublish && <PublishEventAnnouncementForm eventId={eventId} />}
          {board.announcements.length ? (
            <ol className="announcement-list stack" role="list">
              {board.announcements.map(({ id, text, publishedAt }) => (
                <li key={id}>
                  <time dateTime={publishedAt}>{announcementDate.format(new Date(publishedAt))} UTC</time>
                  <p>{text}</p>
                </li>
              ))}
            </ol>
          ) : <p>No announcements yet.</p>}
          {board.truncated && <p className="announcement-note">{`Showing the latest ${eventBoardReadLimit} announcements.`}</p>}
        </>
      )}
    </section>
  );
}

async function needsContactEmail(uid: string): Promise<boolean> {
  try {
    return await new GuestContacts().readEmail(uid) === null;
  } catch {
    console.error("Taal could not read the guest contact email for the event prompt.");
    return false;
  }
}

export default async function EventPage({ params }: PageProps<"/events/[eventId]">) {
  const { eventId } = await params;
  if (!isEventId(eventId)) notFound();

  const session = await getCurrentSession();
  if (!session) {
    return (
      <main className="page">
        <h1>Sign in to view the event</h1>
        <SignInForm returnPath={`/events/${eventId}`} />
      </main>
    );
  }

  const event = await readEventView(eventId, session.uid);
  if (!event) notFound();
  if (event.role === "preview") {
    return (
      <main className="page event-page">
        <h1>{event.name}</h1>
        <ListedEventHost hostDisplayName={event.hostDisplayName} hostProfileId={event.hostProfileId} />
        <p>This event is locked. Ask the host for an invitation to join.</p>
        {event.featuredArtists && (
          <p className="featured-artists"><strong>Featured artists</strong> {event.featuredArtists.join(" · ")}</p>
        )}
        {event.banner && <div className="event-photo"><EventMediaImage eventId={eventId} image={event.banner} eager /></div>}
      </main>
    );
  }
  const references = "details" in event ? event.details.referenceImages : undefined;
  const canReadBoard = event.role === "host" || event.rsvpStatus === "confirmed";
  const showContactEmailPrompt = event.role === "guest" && event.rsvpStatus === "confirmed" &&
    session.signInProvider === "phone" && await needsContactEmail(session.uid);
  // The board checks membership and RSVP again in its own transaction.
  const board = canReadBoard ? await readAnnouncementBoard(eventId, session.uid) : undefined;

  return (
    <main className="page event-page">
      <h1>{event.name}</h1>
      {event.role === "guest" && (
        <RsvpSection eventId={eventId} rsvpStatus={event.rsvpStatus} />
      )}
      {showContactEmailPrompt && <ContactEmailForm key={eventId} initialContactEmail={null} eventPrompt />}
      {event.photo && <div className="event-photo"><EventMediaImage eventId={eventId} image={event.photo} eager /></div>}
      {"details" in event && (
        <section aria-labelledby="event-details">
          <h2 id="event-details">Event details</h2>
          <dl>
            <dt>Start time</dt>
            <dd>{event.details.startAt ? (
              <time dateTime={event.details.startAt}>
                {timeFormat.format(new Date(event.details.startAt))} UTC
              </time>
            ) : "TBA"}</dd>
            {privateDetailKeys.map((key) => {
              const value = event.details[key];
              if (!value && key !== "location") return null;
              return (
                <div key={key}>
                  <dt>{key === "lastEntryTime" ? "Last entry time" : privateDetailFields[key].label}</dt>
                  <dd>{value ?? "TBA"}</dd>
                </div>
              );
            })}
          </dl>
        </section>
      )}
      {references && references.length > 0 && (
        <section aria-labelledby="event-reference-images">
          <h2 id="event-reference-images">Reference images</h2>
          <ul className="event-image-list invite-list">
            {references.map((image, index) => (
              <li key={image.id}>
                <a className="event-image-link" href={eventImageUrl(eventId, image.id)}
                  aria-label={`Open reference image ${index + 1}${image.alt ? ` (${image.alt})` : ""}`}>
                  <EventMediaImage eventId={eventId} image={image} />
                </a>
              </li>
            ))}
          </ul>
        </section>
      )}
      {board !== undefined && <AnnouncementBoard eventId={eventId} board={board} />}
      {event.role === "guest" && event.rsvpStatus === "confirmed" && <SharedTracklistSection eventId={eventId} uid={session.uid} />}
      {event.role === "guest" && event.rsvpStatus === "confirmed" && (event.songRequestsOpen ? (
        <TrackSearchSection eventId={eventId} closesAt={event.songRequestsClosesAt ?? null} />
      ) : (
        <section aria-labelledby="event-song-requests-closed">
          <h2 id="event-song-requests-closed">Request a song</h2>
          <p className="invite-meta">Song requests are closed.</p>
        </section>
      ))}
    </main>
  );
}

import Link from "next/link";

/** Links from the event page to the editors a guest with the editing grant can use. */
export default function EventEditorLinks({ eventId }: { eventId: string }) {
  const base = `/host/events/${encodeURIComponent(eventId)}`;
  return (
    <nav className="invite-actions" aria-label="Edit this event">
      <Link href={`${base}/details`}>Edit event details</Link>
      <Link href={`${base}/schedule`}>Edit date and time</Link>
      <Link href={`${base}/media`}>Manage event images</Link>
    </nav>
  );
}

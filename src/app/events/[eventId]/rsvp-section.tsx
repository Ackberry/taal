"use client";

import { useRouter } from "next/navigation";
import { useEffect, useRef, useState, useTransition } from "react";

const rsvpLabels = {
  none: "You haven’t RSVPed yet.",
  waitlisted: "You’re on the waitlist.",
  confirmed: "You’re going.",
};

export default function RsvpSection({
  eventId,
  rsvpStatus,
}: {
  eventId: string;
  rsvpStatus: keyof typeof rsvpLabels;
}) {
  const router = useRouter();
  const button = useRef<HTMLButtonElement>(null);
  const statusText = useRef<HTMLParagraphElement>(null);
  const moveFocusOnResult = useRef(false);
  const [saving, setSaving] = useState(false);
  const [refreshing, startRefresh] = useTransition();
  const [error, setError] = useState(false);
  const pending = saving || refreshing;
  const canCancel = rsvpStatus !== "none";
  const pendingLabel = canCancel ? "Canceling your RSVP…" : "Saving your RSVP…";

  useEffect(() => {
    // Announce a new RSVP result before the focused button becomes a cancellation action.
    if (rsvpStatus !== "none" && moveFocusOnResult.current) {
      moveFocusOnResult.current = false;
      statusText.current?.focus();
    }
  }, [rsvpStatus]);

  async function saveRsvp() {
    if (pending) return;

    setSaving(true);
    setError(false);
    try {
      const response = await fetch(`/api/events/${eventId}/rsvp`, {
        method: canCancel ? "DELETE" : "POST",
      });
      if (response.ok || response.status === 401 || response.status === 404) {
        moveFocusOnResult.current = !canCancel && response.ok && document.activeElement === button.current;
        startRefresh(() => router.refresh());
      } else {
        setError(true);
      }
    } catch {
      setError(true);
    } finally {
      setSaving(false);
    }
  }

  return (
    <section aria-labelledby="event-rsvp">
      <h2 id="event-rsvp">RSVP status</h2>
      <div className="stack">
        <p ref={statusText} role="status" tabIndex={-1}>
          {pending ? pendingLabel : rsvpLabels[rsvpStatus]}
        </p>
        <button ref={button} className={canCancel ? "button button-secondary" : "button"}
          type="button" aria-disabled={pending} onClick={saveRsvp}>
          {canCancel ? "Cancel RSVP" : "RSVP"}
        </button>
        {error && (
          <p className="error" role="alert">
            {canCancel ? "We couldn’t cancel your RSVP. Try again." : "We couldn’t save your RSVP. Try again."}
          </p>
        )}
      </div>
    </section>
  );
}

"use client";

import { useRouter } from "next/navigation";
import { useEffect, useRef, useState, useTransition } from "react";
import { useConfirmCanceledRsvp } from "./canceled-rsvp";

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
  const confirmCanceledRsvp = useConfirmCanceledRsvp();
  const button = useRef<HTMLButtonElement>(null);
  const statusText = useRef<HTMLParagraphElement>(null);
  const moveFocusOnResult = useRef(false);
  const [saving, setSaving] = useState(false);
  const [refreshing, startRefresh] = useTransition();
  const [error, setError] = useState(false);
  const [confirmingCancellation, setConfirmingCancellation] = useState(false);
  const pending = saving || refreshing;
  const canCancel = rsvpStatus !== "none";
  const showConfirmation = canCancel && confirmingCancellation;
  const buttonLabel = showConfirmation ? "Keep RSVP" : canCancel ? "Cancel RSVP" : "RSVP";
  const pendingLabel = canCancel ? "Canceling your RSVP…" : "Saving your RSVP…";
  const statusLabel = showConfirmation
    ? "You’ll leave this event and need a live invite to rejoin."
    : rsvpLabels[rsvpStatus];

  useEffect(() => {
    // Announce a new RSVP result before the focused button becomes a cancellation action.
    if (rsvpStatus !== "none" && moveFocusOnResult.current) {
      moveFocusOnResult.current = false;
      statusText.current?.focus();
    }
  }, [rsvpStatus]);

  function handleRsvpButton() {
    if (pending) return;
    if (canCancel) {
      setConfirmingCancellation(!showConfirmation);
      setError(false);
      return;
    }
    void saveRsvp("POST");
  }

  async function saveRsvp(method: "POST" | "DELETE") {
    if (pending) return;

    setSaving(true);
    setError(false);
    try {
      const response = await fetch(`/api/events/${eventId}/rsvp`, { method });
      if (response.ok || response.status === 401 || response.status === 404) {
        moveFocusOnResult.current = method === "POST" && response.ok && document.activeElement === button.current;
        if (method === "DELETE" && response.ok) confirmCanceledRsvp();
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
          {pending ? pendingLabel : statusLabel}
        </p>
        <button ref={button} className={canCancel && !showConfirmation ? "button button-secondary" : "button"}
          type="button" aria-disabled={pending} onClick={handleRsvpButton}>
          {buttonLabel}
        </button>
        {showConfirmation && (
          <button className="button button-secondary" type="button" aria-disabled={pending}
            onClick={() => void saveRsvp("DELETE")}>
            Yes, cancel RSVP
          </button>
        )}
        {error && (
          <p className="error" role="alert">
            {canCancel ? "We couldn’t cancel your RSVP. Try again." : "We couldn’t save your RSVP. Try again."}
          </p>
        )}
      </div>
    </section>
  );
}

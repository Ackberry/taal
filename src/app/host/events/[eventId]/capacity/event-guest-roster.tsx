"use client";

import { useRouter } from "next/navigation";
import { useRef, useState, useTransition } from "react";
import type { HostGuest } from "@/lib/events/host-capacity-input";

const rsvpLabels = {
  confirmed: "Confirmed",
  waitlisted: "Waitlisted",
  none: "No RSVP",
};

const failureMessage = "Couldn’t remove the guest. Try again.";

export default function EventGuestRoster({ eventId, guests }: { eventId: string; guests: HostGuest[] }) {
  const router = useRouter();
  const heading = useRef<HTMLHeadingElement>(null);
  const [removing, setRemoving] = useState(false);
  const [refreshing, startRefresh] = useTransition();
  const [error, setError] = useState("");
  const [status, setStatus] = useState("");
  const pending = removing || refreshing;

  function refreshRoster() {
    heading.current?.focus();
    startRefresh(() => router.refresh());
  }

  async function removeGuest({ participantId, label }: HostGuest) {
    if (pending || !window.confirm(`Remove ${label}? They’ll lose access to this event and can’t rejoin through an invite.`)) return;

    setError("");
    setStatus("");
    setRemoving(true);
    try {
      const response = await fetch(`/api/host/events/${eventId}/guests/${participantId}`, { method: "DELETE" });
      const result = await response.json();
      if (!response.ok) {
        setError(result.message ?? failureMessage);
        if (response.status === 404) refreshRoster();
        return;
      }

      setStatus(result.promotedCount ? "Guest removed. The next guest on the waitlist was confirmed." : "Guest removed.");
      refreshRoster();
    } catch {
      setError(failureMessage);
    } finally {
      setRemoving(false);
    }
  }

  return (
    <section className="stack invite-panel" aria-labelledby="guest-roster-heading">
      <h2 id="guest-roster-heading" ref={heading} tabIndex={-1}>Guest roster</h2>
      {guests.length === 0 ? <p>No active guests.</p> : (
        <ul className="stack guest-roster">
          {guests.map((guest) => (
            <li key={guest.participantId}>
              <div className="invite-meta">
                <h3>{guest.label}</h3>
                <p>{rsvpLabels[guest.rsvpStatus]}</p>
              </div>
              <button className="button button-secondary" type="button" aria-disabled={pending}
                aria-label={`Remove ${guest.label}`} onClick={() => removeGuest(guest)}>
                Remove
              </button>
            </li>
          ))}
        </ul>
      )}
      {error && <p className="error" role="alert">{error}</p>}
      <div role="status">{status}</div>
    </section>
  );
}

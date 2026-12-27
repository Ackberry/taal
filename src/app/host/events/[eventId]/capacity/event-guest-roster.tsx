"use client";

import { useRouter } from "next/navigation";
import { useRef, useState, useTransition } from "react";
import type { EventGrant } from "@/lib/events/event-grants";
import type { HostGuest } from "@/lib/events/host-capacity-input";
import GuestPermissionsEditor, { grantLabels, guestPermissionsEditorId } from "./guest-permissions-editor";

const rsvpLabels = {
  confirmed: "Confirmed",
  waitlisted: "Waitlisted",
  none: "No RSVP",
};

const failureMessage = "Couldn’t remove the guest. Try again.";

function grantSummary(grants: EventGrant[]) {
  return grants.length ? grants.map((grant) => grantLabels[grant]).join(", ") : "Standard guest access";
}

export default function EventGuestRoster({ eventId, guests }: { eventId: string; guests: HostGuest[] }) {
  const router = useRouter();
  const heading = useRef<HTMLHeadingElement>(null);
  const editToggles = useRef(new Map<string, HTMLButtonElement>());
  const [editing, setEditing] = useState<string | null>(null);
  const [removing, setRemoving] = useState<string | null>(null);
  const [refreshing, startRefresh] = useTransition();
  const [error, setError] = useState("");
  const [status, setStatus] = useState("");
  const pending = removing !== null || refreshing;

  function refreshRoster(removalDone = false) {
    heading.current?.focus();
    startRefresh(() => {
      router.refresh();
      // In the transition, so the button says "Removing…" until the refreshed roster arrives.
      if (removalDone) setRemoving(null);
    });
  }

  async function removeGuest({ participantId, label }: HostGuest) {
    if (pending || !window.confirm(`Remove ${label}? They’ll lose access to this event and can’t rejoin through an invite.`)) return;

    setError("");
    setStatus(`Removing ${label}…`);
    setRemoving(participantId);
    try {
      const response = await fetch(`/api/host/events/${encodeURIComponent(eventId)}/guests/${encodeURIComponent(participantId)}`, {
        method: "DELETE",
      });
      const result = await response.json();
      if (!response.ok) {
        setStatus("");
        setError(result.message ?? failureMessage);
        if (response.status === 404) refreshRoster(true);
        else setRemoving(null);
        return;
      }

      if (editing === participantId) setEditing(null);
      setStatus(result.promotedCount ? "Guest removed. The next guest on the waitlist was confirmed." : "Guest removed.");
      refreshRoster(true);
    } catch {
      setStatus("");
      setError(failureMessage);
      setRemoving(null);
    }
  }

  function closeEditor(participantId: string, saved: boolean) {
    setEditing(null);
    if (saved) setStatus("Permissions saved.");
    else if (removing === null) setStatus("");
    editToggles.current.get(participantId)?.focus();
    if (saved) startRefresh(() => router.refresh());
  }

  function permissionsConflict(message: string) {
    setEditing(null);
    setStatus("");
    setError(message);
    refreshRoster();
  }

  return (
    <section className="stack invite-panel" aria-labelledby="guest-roster-heading">
      <h2 id="guest-roster-heading" ref={heading} tabIndex={-1}>Guest roster</h2>
      {guests.length === 0 ? <p>No active guests.</p> : (
        <ul className="stack guest-roster">
          {guests.map((guest) => {
            const confirmed = guest.rsvpStatus === "confirmed";
            const open = confirmed && editing === guest.participantId;
            return (
              <li key={guest.participantId}>
                <div className="invite-meta">
                  <h3>{guest.label}</h3>
                  <p>{rsvpLabels[guest.rsvpStatus]}</p>
                  {confirmed && <p>{grantSummary(guest.grants)}</p>}
                </div>
                <div className="guest-permissions-actions">
                  {confirmed && (
                    <button className="button button-secondary" type="button" aria-expanded={open} aria-disabled={pending}
                      aria-controls={open ? guestPermissionsEditorId(guest) : undefined}
                      aria-label={`Edit permissions for ${guest.label}`}
                      ref={(button) => {
                        if (button) editToggles.current.set(guest.participantId, button);
                        else editToggles.current.delete(guest.participantId);
                      }}
                      onClick={() => {
                        if (pending) return;
                        setStatus("");
                        setError("");
                        setEditing(open ? null : guest.participantId);
                      }}>
                      Edit permissions
                    </button>
                  )}
                  <button className="button button-secondary" type="button" aria-disabled={pending}
                    aria-label={`${removing === guest.participantId ? "Removing" : "Remove"} ${guest.label}`}
                    onClick={() => removeGuest(guest)}>
                    {removing === guest.participantId ? "Removing…" : "Remove"}
                  </button>
                </div>
                {open && (
                  <GuestPermissionsEditor eventId={eventId} guest={guest}
                    onClose={(saved) => closeEditor(guest.participantId, saved)} onConflict={permissionsConflict} />
                )}
              </li>
            );
          })}
        </ul>
      )}
      {error && <p className="error" role="alert">{error}</p>}
      <div role="status">{status}</div>
    </section>
  );
}

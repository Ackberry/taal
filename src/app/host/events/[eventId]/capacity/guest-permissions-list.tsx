"use client";

import { useRouter } from "next/navigation";
import { useEffect, useRef, useState, useTransition, type FormEvent } from "react";
import { eventGrants, type EventGrant } from "@/lib/events/event-grants";
import type { HostCapacityView } from "@/lib/events/host-capacity-input";

type Guest = HostCapacityView["confirmedGuests"][number];

const grantLabels: Record<EventGrant, string> = {
  postAnnouncements: "Publish announcements",
  editDetails: "Edit event details",
};

const failureMessage = "Couldn’t save permissions. Try again.";

function grantSummary(grants: EventGrant[]) {
  return grants.length ? grants.map((grant) => grantLabels[grant]).join(", ") : "Standard guest access";
}

function GuestPermissionsEditor({ eventId, guest, onClose }: { eventId: string; guest: Guest; onClose: (saved: boolean) => void }) {
  const router = useRouter();
  const [selected, setSelected] = useState(guest.grants);
  const [saving, setSaving] = useState(false);
  const [error, setError] = useState("");
  const [refreshing, startRefresh] = useTransition();
  const firstOption = useRef<HTMLInputElement>(null);
  const pending = saving || refreshing;
  const formId = `guest-permissions-${guest.participantId}`;

  useEffect(() => firstOption.current?.focus(), []);

  async function save(submission: FormEvent<HTMLFormElement>) {
    submission.preventDefault();
    if (pending) return;

    setError("");
    setSaving(true);
    try {
      const response = await fetch(`/api/host/events/${eventId}/guests/${guest.participantId}/permissions`, {
        method: "PUT",
        headers: { "content-type": "application/json" },
        body: JSON.stringify({ grants: selected }),
      });
      if (!response.ok) {
        const result = await response.json().catch(() => ({}));
        setError(result.message ?? failureMessage);
        if (response.status === 409) startRefresh(() => router.refresh());
        return;
      }

      startRefresh(() => router.refresh());
      onClose(true);
    } catch {
      setError(failureMessage);
    } finally {
      setSaving(false);
    }
  }

  return (
    <form className="stack" id={formId} method="post" onSubmit={save}>
      <fieldset className="stack invite-expiration" disabled={pending}>
        <legend>Permissions for {guest.label}</legend>
        {eventGrants.map((grant, index) => (
          <label className="invite-choice" key={grant}>
            <input type="checkbox" name="grants" value={grant} ref={index === 0 ? firstOption : undefined}
              checked={selected.includes(grant)} onChange={(change) => {
                setSelected((grants) => eventGrants.filter((option) => (
                  option === grant ? change.target.checked : grants.includes(option)
                )));
                setError("");
              }} />
            {grantLabels[grant]}
          </label>
        ))}
      </fieldset>
      <p className="invite-meta">Guests can use these permissions while their RSVP stays confirmed.</p>
      <div className="guest-permissions-actions">
        <button className="button" type="submit" disabled={pending}>{pending ? "Saving…" : "Save permissions"}</button>
        <button className="button button-secondary" type="button" disabled={saving} onClick={() => onClose(false)}>Cancel</button>
      </div>
      {error && <p className="error" role="alert">{error}</p>}
    </form>
  );
}

export default function GuestPermissionsList({ eventId, guests }: { eventId: string; guests: Guest[] }) {
  const [editing, setEditing] = useState<string | null>(null);
  const [status, setStatus] = useState("");
  const toggles = useRef(new Map<string, HTMLButtonElement>());

  function close(participantId: string, saved: boolean) {
    setEditing(null);
    setStatus(saved ? "Permissions saved." : "");
    toggles.current.get(participantId)?.focus();
  }

  return (
    <section className="stack invite-panel" aria-labelledby="guest-permissions-heading">
      <h2 id="guest-permissions-heading">Confirmed guests</h2>
      {guests.length === 0 ? (
        <p className="invite-meta">Guests appear here after their RSVP is confirmed.</p>
      ) : (
        <ul className="stack guest-permissions-list">
          {guests.map((guest) => {
            const open = editing === guest.participantId;
            return (
              <li className="stack" key={guest.participantId}>
                <div>
                  <h3>{guest.label}</h3>
                  <p className="invite-meta">{grantSummary(guest.grants)}</p>
                </div>
                <button className="button button-secondary" type="button" aria-expanded={open}
                  aria-controls={open ? `guest-permissions-${guest.participantId}` : undefined}
                  aria-label={`Edit permissions for ${guest.label}`}
                  ref={(button) => {
                    if (button) toggles.current.set(guest.participantId, button);
                    else toggles.current.delete(guest.participantId);
                  }}
                  onClick={() => {
                    setStatus("");
                    setEditing(open ? null : guest.participantId);
                  }}>
                  Edit permissions
                </button>
                {open && (
                  <GuestPermissionsEditor eventId={eventId} guest={guest}
                    onClose={(saved) => close(guest.participantId, saved)} />
                )}
              </li>
            );
          })}
        </ul>
      )}
      <div role="status">{status}</div>
    </section>
  );
}

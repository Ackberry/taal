"use client";

import { useEffect, useRef, useState, type FormEvent } from "react";
import { eventGrants, type EventGrant } from "@/lib/events/event-grants";
import type { HostGuest } from "@/lib/events/host-capacity-input";

export const grantLabels: Record<EventGrant, string> = {
  postAnnouncements: "Publish announcements",
  editDetails: "Edit event details",
};

const failureMessage = "Couldn’t save permissions. Try again.";

export function guestPermissionsEditorId(guest: HostGuest) {
  return `guest-permissions-${guest.participantId}`;
}

type Props = {
  eventId: string;
  guest: HostGuest;
  onClose: (saved: boolean) => void;
  onConflict: (message: string) => void;
};

export default function GuestPermissionsEditor({ eventId, guest, onClose, onConflict }: Props) {
  const [selected, setSelected] = useState(guest.grants);
  const [saving, setSaving] = useState(false);
  const [error, setError] = useState("");
  const firstOption = useRef<HTMLInputElement>(null);

  useEffect(() => firstOption.current?.focus(), []);

  async function save(submission: FormEvent<HTMLFormElement>) {
    submission.preventDefault();
    if (saving) return;

    setError("");
    setSaving(true);
    try {
      const path = `/api/host/events/${encodeURIComponent(eventId)}/guests/${encodeURIComponent(guest.participantId)}/permissions`;
      const response = await fetch(path, {
        method: "PUT",
        headers: { "content-type": "application/json" },
        body: JSON.stringify({ grants: selected }),
      });
      if (!response.ok) {
        const result = await response.json().catch(() => ({}));
        const message = result.message ?? failureMessage;
        // A conflict means the guest left the confirmed list, so the roster closes this editor and reloads.
        if (response.status === 409) onConflict(message);
        else setError(message);
        return;
      }
      onClose(true);
    } catch {
      setError(failureMessage);
    } finally {
      setSaving(false);
    }
  }

  return (
    <form className="stack guest-permissions-editor" id={guestPermissionsEditorId(guest)} method="post" onSubmit={save}>
      <fieldset className="stack invite-expiration" aria-busy={saving}>
        <legend>Permissions for {guest.label}</legend>
        {eventGrants.map((grant, index) => (
          <label className="invite-choice" key={grant}>
            <input type="checkbox" name="grants" value={grant} ref={index === 0 ? firstOption : undefined}
              checked={selected.includes(grant)} onChange={(change) => {
                // Inputs stay enabled while saving so focus isn't lost; the saved selection can't change.
                if (saving) return;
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
        <button className="button" type="submit" aria-disabled={saving}>{saving ? "Saving…" : "Save permissions"}</button>
        <button className="button button-secondary" type="button" aria-disabled={saving} onClick={() => {
          if (!saving) onClose(false);
        }}>Cancel</button>
      </div>
      {error && <p className="error" role="alert">{error}</p>}
    </form>
  );
}

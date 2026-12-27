"use client";

import { useRouter } from "next/navigation";
import { useState, useTransition, type FormEvent } from "react";
import type { TracklistSharingMode } from "@/lib/events/tracklist-sharing-input";

type ConfirmedGuest = { participantId: string; label: string; selected: boolean };
type Feedback = { type: "status" | "error"; message: string };

const failureMessage = "Couldn’t save tracklist sharing. Try again.";

const modeLabels: Record<TracklistSharingMode, string> = {
  private: "Only me",
  selected: "Selected confirmed guests",
  confirmed: "All confirmed guests, including guests confirmed later",
};

export default function TracklistSharingForm({ eventId, initialMode, confirmedGuests }: {
  eventId: string;
  initialMode: TracklistSharingMode;
  confirmedGuests: ConfirmedGuest[];
}) {
  const router = useRouter();
  const [mode, setMode] = useState(initialMode);
  const [selected, setSelected] = useState(
    () => new Set(confirmedGuests.filter((guest) => guest.selected).map(({ participantId }) => participantId)),
  );
  const [feedback, setFeedback] = useState<Feedback | null>(null);
  const [saving, setSaving] = useState(false);
  const [refreshing, startRefresh] = useTransition();
  const pending = saving || refreshing;

  function toggle(participantId: string, checked: boolean) {
    if (pending) return;
    setSelected((current) => {
      const next = new Set(current);
      if (checked) next.add(participantId);
      else next.delete(participantId);
      return next;
    });
    setFeedback(null);
  }

  async function save(submission: FormEvent<HTMLFormElement>) {
    submission.preventDefault();
    if (pending) return;
    // After a refresh, guests who are no longer confirmed drop out of the list and the selection.
    const participantIds = confirmedGuests.map(({ participantId }) => participantId).filter((id) => selected.has(id));
    if (mode === "selected" && participantIds.length === 0) {
      setFeedback({ type: "error", message: "Select at least one confirmed guest, or choose another option." });
      return;
    }

    setFeedback(null);
    setSaving(true);
    try {
      const response = await fetch(`/api/host/events/${encodeURIComponent(eventId)}/tracklist-sharing`, {
        method: "PUT",
        headers: { "content-type": "application/json" },
        body: JSON.stringify({ mode, participantIds: mode === "selected" ? participantIds : [] }),
      });
      if (!response.ok) {
        const error = await response.json().catch(() => null);
        setFeedback({ type: "error", message: typeof error?.message === "string" ? error.message : failureMessage });
        if (response.status === 409) startRefresh(() => router.refresh());
        return;
      }
      setFeedback({ type: "status", message: "Tracklist sharing saved." });
      startRefresh(() => router.refresh());
    } catch {
      setFeedback({ type: "error", message: failureMessage });
    } finally {
      setSaving(false);
    }
  }

  return (
    <form className="stack invite-panel tracklist-sharing-form" onSubmit={save} aria-labelledby="tracklist-sharing-heading">
      <h2 id="tracklist-sharing-heading">Who can see the tracklist</h2>
      <fieldset className="stack">
        <legend>Share the tracklist and playlist link with</legend>
        {(Object.keys(modeLabels) as TracklistSharingMode[]).map((value) => (
          <label key={value}>
            <input type="radio" name="mode" value={value} checked={mode === value}
              onChange={() => {
                // Inputs stay enabled while saving so focus is kept; changes wait for the save to finish.
                if (pending) return;
                setMode(value);
                setFeedback(null);
              }} />{" "}
            {modeLabels[value]}
          </label>
        ))}
      </fieldset>
      {mode === "selected" && (
        <fieldset className="stack">
          <legend>Confirmed guests</legend>
          {confirmedGuests.length === 0 ? <p>No guests are confirmed yet.</p> : confirmedGuests.map((guest) => (
            <label key={guest.participantId}>
              <input type="checkbox" checked={selected.has(guest.participantId)}
                onChange={(change) => toggle(guest.participantId, change.target.checked)} />{" "}
              {guest.label}
            </label>
          ))}
        </fieldset>
      )}
      <button className="button" type="submit" aria-disabled={pending || undefined}>{pending ? "Saving…" : "Save sharing"}</button>
      {feedback?.type === "error" && <p className="error" role="alert">{feedback.message}</p>}
      <div role="status">{feedback?.type === "status" ? feedback.message : ""}</div>
    </form>
  );
}

"use client";

import { useRouter } from "next/navigation";
import { useState } from "react";

const failure = "Couldn’t delete the event. Try again.";

export default function DeleteEventControl({ eventId, name }: { eventId: string; name: string }) {
  const router = useRouter();
  const [pending, setPending] = useState(false);
  const [error, setError] = useState("");

  async function deleteEvent() {
    if (pending || !window.confirm(
      `Delete ${name}? This event will close permanently in Taal. Confirmed and waitlisted guests with an email address will be emailed.`,
    )) return;

    setPending(true);
    setError("");
    try {
      const response = await fetch(`/api/host/events/${encodeURIComponent(eventId)}`, { method: "DELETE" });
      if (response.status === 204) {
        document.getElementById("host-event-list-title")?.focus();
        router.refresh();
        return;
      }
      const result = await response.json().catch(() => null);
      setError(result?.message ?? failure);
    } catch {
      setError(failure);
    }
    setPending(false);
  }

  return (
    <div className="stack">
      <button className="button button-secondary" type="button" aria-disabled={pending}
        aria-label={`Delete event: ${name}`} onClick={() => void deleteEvent()}>
        {pending ? "Deleting…" : "Delete event"}
      </button>
      {pending && <p role="status">Deleting event…</p>}
      {error && <p className="error" role="alert">{error}</p>}
    </div>
  );
}

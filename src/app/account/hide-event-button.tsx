"use client";

import { useState } from "react";

export default function HideEventButton({ eventId, name }: { eventId: string; name: string }) {
  const [pending, setPending] = useState(false);
  const [hidden, setHidden] = useState(false);
  const [error, setError] = useState("");

  async function hideEvent() {
    if (pending || hidden) return;
    setPending(true);
    setError("");

    try {
      const response = await fetch(`/api/host/events/${eventId}/listing`, {
        method: "PATCH",
        headers: { "content-type": "application/json" },
        body: JSON.stringify({ listed: false }),
      });
      const result = await response.json();
      if (!response.ok) {
        setError(result.message ?? "Couldn’t hide the event.");
        return;
      }
      setHidden(true);
    } catch {
      setError("Couldn’t hide the event. Try again.");
    } finally {
      setPending(false);
    }
  }

  return (
    <>
      <button className="button button-secondary" type="button" aria-label={`Hide event: ${name}`}
        aria-disabled={pending || hidden} data-idle={hidden || undefined} onClick={hideEvent}>
        Hide event
      </button>
      <p role="status">{hidden ? "Hidden from discovery." : pending ? "Hiding event…" : ""}</p>
      {error && <p className="error" role="alert">{error}</p>}
    </>
  );
}

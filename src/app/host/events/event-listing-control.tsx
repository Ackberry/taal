"use client";

import { useState } from "react";

export default function EventListingControl({ eventId, name, initialListed }: {
  eventId: string;
  name: string;
  initialListed: boolean;
}) {
  const [listed, setListed] = useState(initialListed);
  const [pending, setPending] = useState(false);
  const [error, setError] = useState("");
  const action = listed ? "Hide event" : "List event";

  async function saveVisibility() {
    if (pending) return;
    setPending(true);
    setError("");

    try {
      const response = await fetch(`/api/host/events/${eventId}/listing`, {
        method: "PATCH",
        headers: { "content-type": "application/json" },
        body: JSON.stringify({ listed: !listed }),
      });
      const result = await response.json();
      if (!response.ok) {
        setError(result.message ?? "Couldn’t save listing visibility.");
        return;
      }
      setListed(result.listed);
    } catch {
      setError("Couldn’t save listing visibility. Try again.");
    } finally {
      setPending(false);
    }
  }

  return (
    <div className="stack">
      <p className="invite-meta" role="status">
        {listed ? "Listed for discovery" : "Hidden from discovery"}
      </p>
      <button className="button button-secondary" type="button" aria-disabled={pending}
        aria-label={`${action}: ${name}`} onClick={saveVisibility}>
        {pending ? "Saving…" : action}
      </button>
      {error && <p className="error" role="alert">{error}</p>}
    </div>
  );
}

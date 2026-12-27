"use client";

import { useState } from "react";

export default function AcceptHostInvitation({ invite }: { invite: string }) {
  const [pending, setPending] = useState(false);
  const [error, setError] = useState("");

  async function accept() {
    setPending(true);
    setError("");
    try {
      const response = await fetch("/api/host/invitations/accept", {
        method: "POST",
        headers: { "content-type": "application/json" },
        body: JSON.stringify({ invite }),
      });
      if (response.ok) {
        window.location.replace("/host/events");
        return;
      }

      setError((await response.json()).message);
    } catch {
      setError("Couldn’t accept the host invitation. Try again.");
    }
    setPending(false);
  }

  return (
    <div className="stack">
      <p>Accept this invitation to create and manage your events.</p>
      <button type="button" className="button" onClick={accept} disabled={pending}>
        {pending ? "Accepting invitation…" : "Accept host invitation"}
      </button>
      {error && <p className="error" role="alert">{error}</p>}
    </div>
  );
}

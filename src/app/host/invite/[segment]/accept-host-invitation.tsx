"use client";

import { useState } from "react";

export default function AcceptHostInvitation({ invite }: { invite: string }) {
  const [pending, setPending] = useState(false);
  const [message, setMessage] = useState("");

  async function accept() {
    setPending(true);
    setMessage("");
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

      const error = await response.json();
      setMessage(error.message);
    } catch {
      setMessage("Couldn’t accept the host invitation. Try again.");
    }
    setPending(false);
  }

  return (
    <div className="stack">
      <p>Accept this invitation to create and manage your events.</p>
      <button type="button" className="button" onClick={accept} disabled={pending}>
        {pending ? "Accepting invitation…" : "Accept host invitation"}
      </button>
      <p role="status">{message}</p>
    </div>
  );
}

"use client";

import { useState, type FormEvent } from "react";

export default function ScannerPermissions({ eventId, guests }: {
  eventId: string;
  guests: { participantId: string; label: string }[];
}) {
  const [pending, setPending] = useState(false);
  const [message, setMessage] = useState("");

  async function updatePermission(event: FormEvent<HTMLFormElement>) {
    event.preventDefault();
    const values = new FormData(event.currentTarget);
    setPending(true);
    setMessage("");
    try {
      const response = await fetch(`/api/events/${eventId}/check-in`, {
        method: "PATCH",
        headers: { "content-type": "application/json" },
        body: JSON.stringify({ participantId: values.get("participantId"), allowed: values.get("allowed") === "yes" }),
      });
      if (!response.ok) throw new Error();
      setMessage("Check-in permission updated.");
    } catch {
      setMessage("Couldn’t update this permission. Reload the list of confirmed guests.");
    } finally {
      setPending(false);
    }
  }

  return (
    <section aria-labelledby="scanner-permissions">
      <h2 id="scanner-permissions">Check-in permissions</h2>
      {guests.length === 0 ? <p>No confirmed guests yet.</p> : (
        <form className="stack" onSubmit={updatePermission}>
          <label htmlFor="scanner-guest">Confirmed guest</label>
          <select id="scanner-guest" name="participantId" required defaultValue="">
            <option value="" disabled>Choose a guest</option>
            {guests.map((guest) => <option key={guest.participantId} value={guest.participantId}>{guest.label}</option>)}
          </select>
          <label htmlFor="scanner-permission">Permission</label>
          <select id="scanner-permission" name="allowed">
            <option value="yes">Allow check-in</option>
            <option value="no">Revoke check-in</option>
          </select>
          <button className="button button-secondary" disabled={pending} type="submit">Save permission</button>
        </form>
      )}
      <p role="status">{message}</p>
    </section>
  );
}

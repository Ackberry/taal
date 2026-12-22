"use client";

import Link from "next/link";
import { useState } from "react";
import type { SongRequestAvailability } from "@/lib/events/song-request-availability";

type AvailabilityIssue = { code: string; message: string };

const saveFailure = { code: "song_requests_unavailable", message: "Couldn’t change song requests. Try again." };

/** Lets the event owner close or reopen song requests. Requests already made stay listed either way. */
export default function SongRequestAvailabilityControl(
  { eventId, initial }: { eventId: string; initial: SongRequestAvailability },
) {
  const [availability, setAvailability] = useState(initial);
  const [pending, setPending] = useState(false);
  const [error, setError] = useState<AvailabilityIssue | null>(null);
  const [status, setStatus] = useState("");

  async function toggle() {
    if (pending) return;
    const open = !availability.open;
    setPending(true);
    setError(null);
    setStatus("");
    try {
      const response = await fetch(`/api/host/events/${encodeURIComponent(eventId)}/song-requests/availability`, {
        method: "PUT",
        headers: { "content-type": "application/json" },
        body: JSON.stringify({ open }),
      });
      if (!response.ok) {
        const body = await response.json().catch(() => null);
        setError(typeof body?.message === "string" && body.message ? body : saveFailure);
        return;
      }
      const result: SongRequestAvailability = await response.json();
      setAvailability(result);
      setStatus(result.open ? "Song requests reopened." : "Song requests closed.");
    } catch {
      setError(saveFailure);
    } finally {
      setPending(false);
    }
  }

  return (
    <section className="stack invite-panel song-request-availability" aria-labelledby="song-request-availability-title">
      <h2 id="song-request-availability-title">Guest requests</h2>
      <p className="invite-meta">
        {availability.open
          ? "Confirmed guests can request songs."
          : "Song requests are closed. Guests can’t send new requests."}
      </p>
      {error && <p className="error" role="alert">{error.message}</p>}
      {error?.code === "sign_in_required" && <Link href="/">Sign in to Taal</Link>}
      <div>
        {/* aria-disabled keeps keyboard focus on the button while the change saves. */}
        <button className="button button-secondary" type="button" aria-disabled={pending} onClick={toggle}>
          {availability.open ? "Close song requests" : "Reopen song requests"}
        </button>
      </div>
      <p className="invite-meta" role="status">{pending ? "Saving…" : status}</p>
    </section>
  );
}

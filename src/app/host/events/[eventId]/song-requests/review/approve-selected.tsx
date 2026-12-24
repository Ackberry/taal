"use client";

import Link from "next/link";
import { useState, type FormEvent } from "react";

type ApprovalIssue = { code: string; message: string };
const approvalFailure = { code: "events_unavailable", message: "Couldn’t reach Taal. Your songs are still pending. Try again." };

/** Approves the selected pending tracks. `disabled` holds approval back while the review list is changing. */
export default function ApproveSelected({ eventId, trackIds, disabled }: {
  eventId: string;
  trackIds: string[];
  disabled: boolean;
}) {
  const [pending, setPending] = useState(false);
  const [issue, setIssue] = useState<ApprovalIssue | null>(null);
  const [status, setStatus] = useState("");
  const blocked = pending || disabled || trackIds.length === 0;

  async function approve(event: FormEvent<HTMLFormElement>) {
    event.preventDefault();
    if (blocked) return;
    setPending(true);
    setIssue(null);
    setStatus("");
    try {
      const response = await fetch(`/api/host/events/${encodeURIComponent(eventId)}/song-requests/approve`, {
        method: "POST",
        headers: { "content-type": "application/json" },
        body: JSON.stringify({ trackIds }),
      });
      const result = await response.json().catch(() => null);
      if (!response.ok) {
        setIssue(typeof result?.message === "string" ? result : approvalFailure);
        return;
      }
      // Adding songs to Spotify comes later (#84). Say plainly that nothing was added yet.
      const name = result.playlist.name;
      setStatus(result.created
        ? `Created the Spotify playlist “${name}”. The selected songs weren’t added yet and are still pending.`
        : `This event uses the Spotify playlist “${name}”. The selected songs weren’t added yet and are still pending.`);
    } catch {
      setIssue(approvalFailure);
    } finally {
      setPending(false);
    }
  }

  return (
    <form className="stack" aria-label="Add selected songs" onSubmit={approve}>
      <p className="invite-meta">
        If no playlist is linked, Taal creates one named after the event. The playlist may be public on Spotify,
        revealing the event name. Selected songs stay pending because Taal doesn’t add them to Spotify yet.
      </p>
      {issue && (
        <p className="error" role="alert">
          {issue.message}
          {issue.code === "spotify_reconnect_required" && <> <Link href="/host/events#host-spotify-title">Manage Spotify connection</Link></>}
        </p>
      )}
      <button className="button" type="submit" aria-disabled={blocked}>
        {pending ? "Adding…" : "Add selected"}
      </button>
      <p className="invite-meta" role="status">{status}</p>
    </form>
  );
}

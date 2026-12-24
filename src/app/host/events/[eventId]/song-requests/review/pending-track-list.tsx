"use client";

import Link from "next/link";
import { useState, type FormEvent } from "react";
import type { PendingSongRequestTrack } from "@/lib/events/host-song-requests";

type ApprovalIssue = { code: string; message: string };
const approvalFailure = { code: "events_unavailable", message: "Couldn’t reach Taal. Your songs are still pending. Try again." };

export default function PendingTrackList({ eventId, tracks }: { eventId: string; tracks: PendingSongRequestTrack[] }) {
  const [selected, setSelected] = useState(() => new Set<string>());
  const [pending, setPending] = useState(false);
  const [issue, setIssue] = useState<ApprovalIssue | null>(null);
  const [status, setStatus] = useState("");
  const selectedIds = tracks.filter(({ track }) => selected.has(track.id)).map(({ track }) => track.id);
  const selectedCount = selectedIds.length;

  async function approve(event: FormEvent<HTMLFormElement>) {
    event.preventDefault();
    if (pending || selectedCount === 0) return;
    setPending(true);
    setIssue(null);
    setStatus("");
    try {
      const response = await fetch(`/api/host/events/${eventId}/song-requests/approve`, {
        method: "POST",
        headers: { "content-type": "application/json" },
        body: JSON.stringify({ trackIds: selectedIds }),
      });
      const result = await response.json().catch(() => null);
      if (!response.ok) {
        setIssue(typeof result?.message === "string" ? result : approvalFailure);
        return;
      }
      // Adding songs to Spotify comes later (#84). Say plainly that nothing was added yet.
      const name = result.playlist.name;
      setStatus(result.created
        ? `Created the private Spotify playlist “${name}”. The selected songs weren’t added yet and are still pending.`
        : `This event uses the Spotify playlist “${name}”. The selected songs weren’t added yet and are still pending.`);
    } catch {
      setIssue(approvalFailure);
    } finally {
      setPending(false);
    }
  }

  function toggleTrack(id: string, checked: boolean) {
    setSelected((current) => {
      const next = new Set(current);
      if (checked) next.add(id);
      else next.delete(id);
      return next;
    });
  }

  return (
    <form aria-labelledby="pending-tracks-title" onSubmit={approve}>
      <h2 id="pending-tracks-title">Pending tracks</h2>
      <p role="status">{selectedCount} selected</p>
      <ul className="stack invite-list song-request-review-list">
        {tracks.map(({ track, requestCount, submissions }) => (
          <li key={track.id} className="stack invite-panel">
            <label className="invite-choice">
              <input
                type="checkbox"
                checked={selected.has(track.id)}
                onChange={(event) => toggleTrack(track.id, event.target.checked)}
              />
              <span>
                {track.name}
                {track.artists.length > 0 && <span className="invite-meta"> · {track.artists.join(", ")}</span>}
              </span>
            </label>
            <details>
              <summary>{requestCount} {requestCount === 1 ? "request" : "requests"}</summary>
              <ul className="stack song-request-submissions">
                {submissions.map(({ id, name, createdAt }) => (
                  <li key={id}>
                    {name}{" · "}<time className="invite-meta" dateTime={createdAt}>{new Date(createdAt).toUTCString()}</time>
                  </li>
                ))}
              </ul>
            </details>
          </li>
        ))}
      </ul>
      <p className="invite-meta">
        Add creates a private Spotify playlist named after the event if none is linked. Taal doesn’t send songs to
        Spotify yet, so selected songs stay pending.
      </p>
      {issue && (
        <p className="error" role="alert">
          {issue.message}
          {issue.code === "spotify_reconnect_required" && <> <Link href="/host/events#host-spotify-title">Manage Spotify connection</Link></>}
        </p>
      )}
      <button className="button" type="submit" aria-disabled={pending || selectedCount === 0}>
        {pending ? "Adding…" : "Add selected"}
      </button>
      <p className="invite-meta" role="status">{status}</p>
    </form>
  );
}

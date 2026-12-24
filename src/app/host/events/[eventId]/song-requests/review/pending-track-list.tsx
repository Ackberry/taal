"use client";

import { useState } from "react";
import type { PendingSongRequestTrack } from "@/lib/events/host-song-requests";

export default function PendingTrackList({ tracks }: { tracks: PendingSongRequestTrack[] }) {
  const [selected, setSelected] = useState(() => new Set<string>());
  const selectedCount = tracks.filter(({ track }) => selected.has(track.id)).length;

  function toggleTrack(id: string, checked: boolean) {
    setSelected((current) => {
      const next = new Set(current);
      if (checked) next.add(id);
      else next.delete(id);
      return next;
    });
  }

  return (
    <section aria-labelledby="pending-tracks-title">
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
    </section>
  );
}

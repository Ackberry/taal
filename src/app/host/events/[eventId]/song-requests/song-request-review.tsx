"use client";

import { useRouter } from "next/navigation";
import { useRef, useState, useTransition, type RefObject } from "react";
import type { HostSongRequestGroup, HostSongSubmission } from "@/lib/events/host-song-requests";
import { spotifyTrackUrl } from "@/lib/spotify/track";

const failureMessage = "Couldn’t remove the song request. Try again.";

type Removal = {
  busy: boolean;
  requestId: string | null;
  submit: (submission: HostSongSubmission) => void;
};

function RequestTrackList({
  id, title, emptyMessage, tracks, headingRef, removal,
}: {
  id: string;
  title: string;
  emptyMessage: string;
  tracks: HostSongRequestGroup[];
  headingRef: RefObject<HTMLHeadingElement | null>;
  removal: Removal;
}) {
  return (
    <section className="stack invite-panel" aria-labelledby={id}>
      <h2 id={id} ref={headingRef} tabIndex={-1}>{title}</h2>
      {tracks.length === 0 ? (
        <p className="invite-meta">{emptyMessage}</p>
      ) : (
        <ul className="stack">
          {tracks.map(({ track, submissions }) => (
            <li key={track.id} className="stack">
              <h3>
                <a href={spotifyTrackUrl(track.id)} target="_blank" rel="noopener noreferrer">{track.name} (new tab)</a>
                {track.artists.length ? ` · ${track.artists.join(", ")}` : ""}
              </h3>
              <p className="invite-meta">{submissions.length === 1 ? "1 request" : `${submissions.length} requests`}</p>
              {submissions.length > 0 && (
                <ul className="stack">
                  {submissions.map((submission) => (
                    <li key={`${submission.id}:${submission.version}`}>
                      <p className="invite-meta">
                        Requested by {submission.name} ·{" "}
                        <time dateTime={submission.createdAt}>{new Date(submission.createdAt).toUTCString()}</time>
                      </p>
                      <button
                        className="button button-secondary"
                        type="button"
                        aria-disabled={removal.busy || undefined}
                        aria-label={`Remove request from ${submission.name} for ${track.name}`}
                        onClick={() => removal.submit(submission)}
                      >
                        {removal.requestId === submission.id ? "Removing…" : "Remove request"}
                      </button>
                    </li>
                  ))}
                </ul>
              )}
            </li>
          ))}
        </ul>
      )}
    </section>
  );
}

export default function SongRequestReview({ eventId, pending, linked }: {
  eventId: string;
  pending: HostSongRequestGroup[];
  linked: HostSongRequestGroup[];
}) {
  const router = useRouter();
  const pendingHeading = useRef<HTMLHeadingElement>(null);
  const linkedHeading = useRef<HTMLHeadingElement>(null);
  const [removing, setRemoving] = useState<string | null>(null);
  const [feedback, setFeedback] = useState<{ type: "status" | "error"; message: string } | null>(null);
  const [refreshing, startRefresh] = useTransition();
  const busy = removing !== null || refreshing;

  async function remove({ id, version }: HostSongSubmission, heading: HTMLHeadingElement | null) {
    if (busy) return;

    setFeedback(null);
    setRemoving(id);
    try {
      const response = await fetch(
        `/api/host/events/${encodeURIComponent(eventId)}/song-requests/${encodeURIComponent(id)}` +
          `?version=${encodeURIComponent(version)}`,
        { method: "DELETE" },
      );
      if (response.ok) {
        setFeedback({ type: "status", message: "Song request removed." });
      } else {
        const error = await response.json().catch(() => null);
        setFeedback({ type: "error", message: typeof error?.message === "string" ? error.message : failureMessage });
        if (response.status !== 409) return;
      }

      // The focused button may disappear or belong to a newer submission after the refresh.
      heading?.focus();
      startRefresh(() => router.refresh());
    } catch {
      setFeedback({ type: "error", message: failureMessage });
    } finally {
      setRemoving(null);
    }
  }

  return (
    <>
      <div role="status">{feedback?.type === "status" ? feedback.message : ""}</div>
      {feedback?.type === "error" && <p className="error" role="alert">{feedback.message}</p>}
      <RequestTrackList
        id="pending-requests" title="Pending requests" emptyMessage="No pending song requests."
        tracks={pending} headingRef={pendingHeading}
        removal={{ busy, requestId: removing, submit: (submission) => void remove(submission, pendingHeading.current) }}
      />
      <RequestTrackList
        id="linked-tracks" title="Linked tracklist" emptyMessage="No synced tracks."
        tracks={linked} headingRef={linkedHeading}
        removal={{ busy, requestId: removing, submit: (submission) => void remove(submission, linkedHeading.current) }}
      />
    </>
  );
}

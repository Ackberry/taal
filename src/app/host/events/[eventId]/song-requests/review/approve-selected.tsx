"use client";

import { useState, type FormEvent } from "react";

export type ApprovalFeedback = { type: "status" | "error"; message: string; code?: string };

const approvalFailure = "Couldn’t reach Taal. Check the refreshed list before trying again.";
const offlineFailure = "Couldn’t reach Taal. You appear to be offline. Try again once you’re back online.";

function songs(count: number) {
  return count === 1 ? "1 song" : `${count} songs`;
}

/**
 * Approves the selected pending tracks. `disabled` holds approval back while the review list is changing.
 * The page shows the result: a failure right after this form's button, and a success below the linked tracklist
 * heading, where focus moves, because the form leaves the page once no pending tracks remain. `refresh` is true
 * when the answer means the lists may have changed.
 */
export default function ApproveSelected({ eventId, trackIds, disabled, onResult }: {
  eventId: string;
  trackIds: string[];
  disabled: boolean;
  onResult: (feedback: ApprovalFeedback | null, refresh: boolean, approved: boolean) => void;
}) {
  const [pending, setPending] = useState(false);
  const blocked = pending || disabled || trackIds.length === 0;

  async function approve(event: FormEvent<HTMLFormElement>) {
    event.preventDefault();
    if (blocked) return;
    setPending(true);
    onResult(null, false, false);
    try {
      const response = await fetch(`/api/host/events/${encodeURIComponent(eventId)}/song-requests/approve`, {
        method: "POST",
        headers: { "content-type": "application/json" },
        body: JSON.stringify({ trackIds }),
      });
      const result = await response.json().catch(() => null);
      if (!response.ok) {
        const known = typeof result?.message === "string" && typeof result?.code === "string";
        const code: string | undefined = known ? result.code : undefined;
        // Even a refused add can sync songs that landed during an earlier attempt.
        const refresh = navigator.onLine && (!known || (response.status >= 409 &&
          code !== "playlist_add_in_progress" && code !== "playlist_creation_in_progress"));
        onResult({ type: "error", message: known ? result.message : approvalFailure, code }, refresh, false);
        return;
      }
      const { playlist, created, added, alreadyPresent, remaining, retryAfter } = result as {
        playlist: { name: string }; created: boolean; added: string[]; alreadyPresent: string[];
        remaining?: string[]; retryAfter?: number;
      };
      const message = [
        created ? `Created the Spotify playlist “${playlist.name}”.` : "",
        added.length ? `Added ${songs(added.length)} to “${playlist.name}”.` : "",
        alreadyPresent.length
          ? `${songs(alreadyPresent.length)} ${alreadyPresent.length === 1 ? "was" : "were"} already on the playlist.`
          : "",
      ].filter(Boolean).join(" ");
      if (remaining?.length) {
        // The refreshed list filters the existing selection down to songs still pending.
        onResult({
          type: "error",
          message: `${message} Spotify hasn’t confirmed ${songs(remaining.length)}. Wait ${retryAfter} ${retryAfter === 1 ? "second" : "seconds"}, then choose Add selected to retry.`,
        }, true, false);
        return;
      }
      onResult({ type: "status", message }, true, true);
    } catch {
      // Skip router.refresh() while offline so Next.js doesn't fall back to the browser's offline error page.
      const online = navigator.onLine;
      onResult({ type: "error", message: online ? approvalFailure : offlineFailure }, online, false);
    } finally {
      setPending(false);
    }
  }

  return (
    <form className="stack" aria-label="Add selected songs" onSubmit={approve}>
      <p className="invite-meta">
        Add sends the selected songs to the event’s Spotify playlist. If no playlist is linked, Taal creates one named
        after the event. The playlist may be public on Spotify, revealing the event name.
      </p>
      <button className="button" type="submit" aria-disabled={blocked}
        data-idle={!(pending || disabled) || undefined}>
        {pending ? "Adding…" : "Add selected"}
      </button>
    </form>
  );
}

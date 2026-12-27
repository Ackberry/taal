"use client";

import Link from "next/link";
import { useRouter } from "next/navigation";
import { useEffect, useRef, useState, useTransition, type ReactNode, type RefObject } from "react";
import { signInHref } from "@/lib/auth/return-path";
import type { SongRequestReviewTrack, HostSongSubmission } from "@/lib/events/host-song-requests";
import { spotifyTrackUrl } from "@/lib/spotify/track";
import ApproveSelected, { type ApprovalFeedback } from "./approve-selected";

const failureMessage = "Couldn’t remove the song request. Try again.";

type ListName = "pending" | "linked";

/** The outcome of a removal, shown under the list heading or, for a failure that keeps focus, under the button. */
type RemovalFeedback = { list: ListName; type: "status" | "error"; message: string; at: "heading" | "button" };

type Removal = {
  busy: boolean;
  requestId: string | null;
  /** The request whose button last started a removal. Its error region is mounted before the result arrives. */
  lastRequestId: string | null;
  /** A failure that leaves focus on the button. */
  buttonError: string | null;
  buttonErrorRef: RefObject<HTMLParagraphElement | null>;
  submit: (submission: HostSongSubmission) => void;
};

const requestCount = (count: number) => count === 1 ? "1 request" : `${count} requests`;
const songName = ({ name, artists }: SongRequestReviewTrack["track"]) =>
  artists.length > 0 ? `${name} by ${artists.join(", ")}` : name;
const requestedAt = (createdAt: string) => new Date(createdAt).toUTCString();

/**
 * Names every remove button on the page, in both lists, so that no two match. A name that is already unique stays
 * "Remove request from {name} for {song}". Otherwise it adds the request time the page shows next to the button and,
 * if that still matches, the request's position among the matching buttons.
 */
function removeButtonNames(lists: SongRequestReviewTrack[][]) {
  const entries = lists.flat().flatMap(({ track, submissions }) => submissions.map((submission) => ({
    id: submission.id,
    base: `Remove request from ${submission.name} for ${track.name}`,
    time: requestedAt(submission.createdAt),
  })));
  const counts = (names: string[]) => names.reduce((count, name) => count.set(name, (count.get(name) ?? 0) + 1), new Map<string, number>());
  const baseCounts = counts(entries.map(({ base }) => base));
  const timed = entries.map(({ base, time }) => baseCounts.get(base)! > 1 ? `${base}, requested ${time}` : base);
  const timedCounts = counts(timed);
  const seen = new Map<string, number>();
  return new Map(entries.map(({ id }, index) => {
    const name = timed[index];
    const of = timedCounts.get(name)!;
    if (of === 1) return [id, name];
    const position = (seen.get(name) ?? 0) + 1;
    seen.set(name, position);
    return [id, `${name} (${position} of ${of})`];
  }));
}

function RequestTrackList({
  id, title, emptyMessage, tracks, headingRef, removal, removeNames, selection, intro, outro, children,
}: {
  id: string;
  title: string;
  emptyMessage: string;
  tracks: SongRequestReviewTrack[];
  headingRef: RefObject<HTMLHeadingElement | null>;
  removal: Removal;
  /** Remove button names by request ID, distinct across the page. */
  removeNames: ReadonlyMap<string, string>;
  selection?: { selected: ReadonlySet<string>; toggle: (id: string, checked: boolean) => void; busy: boolean };
  /** Shown right below the heading, even when the list is empty. */
  intro?: ReactNode;
  /** Shown after the list and `children`, even when the list is empty. */
  outro?: ReactNode;
  children?: ReactNode;
}) {
  return (
    <section className="stack invite-panel" aria-labelledby={id}>
      <h2 id={id} ref={headingRef} tabIndex={-1}>{title}</h2>
      {intro}
      {selection && tracks.length > 0 &&
        <p role="status">{tracks.filter(({ track }) => selection.selected.has(track.id)).length} selected</p>}
      {tracks.length === 0 ? (
        <p className="invite-meta">{emptyMessage}</p>
      ) : (
        <ul className="stack invite-list song-request-review-list">
          {tracks.map(({ track, requestCount: count, submissions }) => (
            <li key={track.id} className="stack">
              {selection ? (
                <label className="invite-choice">
                  <input
                    type="checkbox"
                    checked={selection.selected.has(track.id)}
                    disabled={selection.busy}
                    onChange={(event) => selection.toggle(track.id, event.target.checked)}
                  />
                  <span>
                    {track.name}
                    {track.artists.length > 0 && <span className="invite-meta"> · {track.artists.join(", ")}</span>}
                  </span>
                </label>
              ) : (
                <h3>
                  <a href={spotifyTrackUrl(track.id)} target="_blank" rel="noopener noreferrer">{track.name} (new tab)</a>
                  {track.artists.length > 0 && <span className="invite-meta"> · {track.artists.join(", ")}</span>}
                </h3>
              )}
              {submissions.length === 0 ? (
                <p className="invite-meta">0 requests</p>
              ) : (
                <details>
                  {/* The name starts with the visible count, and the summary still reports whether it's expanded. */}
                  <summary aria-label={`${requestCount(count)} for ${songName(track)}`}>{requestCount(count)}</summary>
                  <ul className="stack song-request-submissions">
                    {submissions.map((submission) => (
                      <li key={`${submission.id}:${submission.version}`}>
                        <p className="invite-meta">
                          Requested by {submission.name} ·{" "}
                          <time dateTime={submission.createdAt}>{requestedAt(submission.createdAt)}</time>
                        </p>
                        <button
                          className="button button-secondary"
                          type="button"
                          aria-disabled={removal.busy || undefined}
                          aria-label={removeNames.get(submission.id)}
                          onClick={() => removal.submit(submission)}
                        >
                          {removal.requestId === submission.id ? "Removing…" : "Remove request"}
                        </button>
                        {removal.lastRequestId === submission.id && (
                          // Mounted when the removal starts, so a failure is announced when its text arrives.
                          <p ref={removal.buttonErrorRef} className="error" role="alert">{removal.buttonError ?? ""}</p>
                        )}
                      </li>
                    ))}
                  </ul>
                </details>
              )}
            </li>
          ))}
        </ul>
      )}
      {tracks.length > 0 && children}
      {outro}
    </section>
  );
}

export default function SongRequestReview({ eventId, pending, linked }: {
  eventId: string;
  pending: SongRequestReviewTrack[];
  linked: SongRequestReviewTrack[];
}) {
  const router = useRouter();
  const pendingHeading = useRef<HTMLHeadingElement>(null);
  const linkedHeading = useRef<HTMLHeadingElement>(null);
  const successMessage = useRef<HTMLParagraphElement>(null);
  const approvalError = useRef<HTMLParagraphElement>(null);
  const pendingNotice = useRef<HTMLParagraphElement>(null);
  const removalError = useRef<HTMLParagraphElement>(null);
  const [selected, setSelected] = useState(() => new Set<string>());
  const [removing, setRemoving] = useState<string | null>(null);
  const [lastRemoval, setLastRemoval] = useState<{ list: ListName; requestId: string } | null>(null);
  const [feedback, setFeedback] = useState<RemovalFeedback | null>(null);
  const [approval, setApproval] = useState<ApprovalFeedback | null>(null);
  const [approving, setApproving] = useState(false);
  const [refreshing, startRefresh] = useTransition();
  const busy = removing !== null || refreshing || approving;
  const removeNames = removeButtonNames([pending, linked]);

  // Keep the approval result on screen. This runs again after the refresh, which can remove the whole pending list
  // from above the success message and leave the scroll position far past it.
  useEffect(() => {
    if (approval?.type === "error") {
      approvalError.current?.scrollIntoView({ block: "nearest" });
    } else if (approval) {
      linkedHeading.current?.scrollIntoView({ block: "nearest" });
      successMessage.current?.scrollIntoView({ block: "nearest" });
    }
  }, [approval, refreshing]);

  // Keep the removal result on screen. Focus is on the list heading, with the result right below it, unless the
  // removal failed and focus stayed on its button. This runs again after the refresh, which can shorten the page.
  useEffect(() => {
    if (!feedback) return;
    if (feedback.at === "button") {
      removalError.current?.scrollIntoView({ block: "nearest" });
      return;
    }
    const [heading, notice] = feedback.list === "pending"
      ? [pendingHeading.current, pendingNotice.current]
      : [linkedHeading.current, successMessage.current];
    heading?.scrollIntoView({ block: "nearest" });
    notice?.scrollIntoView({ block: "nearest" });
  }, [feedback, refreshing]);

  function toggleTrack(id: string, checked: boolean) {
    setSelected((current) => {
      const next = new Set(current);
      if (checked) next.add(id);
      else next.delete(id);
      return next;
    });
  }

  function approvalResult(result: ApprovalFeedback | null, refresh: boolean, approved: boolean) {
    // A null result marks the start of a request.
    setApproving(result === null);
    setFeedback(null);
    setApproval(result);
    if (approved) {
      // The added rows leave the pending list, so move focus to the tracklist they join.
      setSelected(new Set());
      linkedHeading.current?.focus();
    }
    if (refresh) startRefresh(() => router.refresh());
  }

  async function remove({ id, version }: HostSongSubmission, list: ListName) {
    if (busy) return;

    const heading = list === "pending" ? pendingHeading.current : linkedHeading.current;
    const result = (type: RemovalFeedback["type"], message: string, at: RemovalFeedback["at"]) =>
      setFeedback({ list, type, message, at });
    setFeedback(null);
    setApproval(null);
    setLastRemoval({ list, requestId: id });
    setRemoving(id);
    try {
      const response = await fetch(
        `/api/host/events/${encodeURIComponent(eventId)}/song-requests/${encodeURIComponent(id)}` +
          `?version=${encodeURIComponent(version)}`,
        { method: "DELETE" },
      );
      if (response.ok) {
        result("status", "Song request removed.", "heading");
      } else {
        const error = await response.json().catch(() => null);
        const message = typeof error?.message === "string" ? error.message : failureMessage;
        // Only a changed request refreshes the list. Otherwise the button stays, so focus stays on it to retry.
        if (response.status !== 409) {
          result("error", message, "button");
          setRemoving(null);
          return;
        }
        result("error", message, "heading");
      }

      // The focused button may disappear or belong to a newer submission after the refresh.
      heading?.focus();
      startRefresh(() => {
        router.refresh();
        // In the transition, so the button says "Removing…" until the refreshed lists arrive.
        setRemoving(null);
      });
    } catch {
      result("error", failureMessage, "button");
      setRemoving(null);
    }
  }

  const notice = (list: ListName) => feedback?.at === "heading" && feedback.list === list ? feedback : null;
  const pendingResult = notice("pending");
  const linkedResult = notice("linked");
  const buttonError = (list: ListName) => feedback?.at === "button" && feedback.list === list ? feedback.message : null;
  const lastRequestId = (list: ListName) => lastRemoval?.list === list ? lastRemoval.requestId : null;

  return (
    <>
      <RequestTrackList
        removeNames={removeNames}
        id="pending-requests" title="Pending tracks" emptyMessage="No pending song requests."
        tracks={pending} headingRef={pendingHeading} selection={{ selected, toggle: toggleTrack, busy }}
        // Focus moves to this heading after a removal from this list, so the result shows right below it. The
        // region stays mounted so the result is announced once.
        intro={<p ref={pendingNotice} role="status" className={pendingResult?.type === "error" ? "error" : "invite-meta"}>
          {pendingResult?.message ?? ""}
        </p>}
        removal={{
          busy, requestId: removing, lastRequestId: lastRequestId("pending"), buttonError: buttonError("pending"),
          buttonErrorRef: removalError, submit: (submission) => void remove(submission, "pending"),
        }}
        outro={approval?.type === "error" && (
          // Right after the button, so the failure shows where the host acted, even on a long list.
          <p ref={approvalError} className="error" role="alert">
            {approval.message}
            {approval.code === "spotify_reconnect_required" &&
              <> <Link href="/host/events#host-spotify-title">Manage Spotify connection</Link></>}
            {approval.code === "sign_in_required" &&
              <> <Link href={signInHref(`/host/events/${encodeURIComponent(eventId)}/song-requests/review`)}>Sign in again</Link></>}
          </p>
        )}
      >
        <ApproveSelected
          eventId={eventId} disabled={busy}
          trackIds={pending.filter(({ track }) => selected.has(track.id)).map(({ track }) => track.id)}
          onResult={approvalResult}
        />
      </RequestTrackList>
      <RequestTrackList
        removeNames={removeNames}
        id="linked-tracks" title="Linked tracklist" emptyMessage="No synced tracks."
        tracks={linked} headingRef={linkedHeading}
        // Focus moves to this heading after an approval or a removal from this list, so the result shows right below
        // it. The region stays mounted so the result is announced once.
        intro={<p ref={successMessage} role="status" className={linkedResult?.type === "error" ? "error" : "invite-meta"}>
          {approval?.type === "status" ? approval.message : linkedResult?.message ?? ""}
        </p>}
        removal={{
          busy, requestId: removing, lastRequestId: lastRequestId("linked"), buttonError: buttonError("linked"),
          buttonErrorRef: removalError, submit: (submission) => void remove(submission, "linked"),
        }}
      />
    </>
  );
}

"use client";

import { useRouter } from "next/navigation";
import { useRef, useState, useTransition } from "react";
import type { BlockedEventGuest } from "@/lib/events/host-event-blocks";

type Feedback = { type: "status" | "error"; message: string };

const failureMessage = "Couldn’t clear the block. Try again.";

function formatBlockedAt(value: string) {
  return new Intl.DateTimeFormat(undefined, { dateStyle: "medium", timeStyle: "short" }).format(new Date(value));
}

export default function BlockedGuestList({ eventId, blockedGuests }: { eventId: string; blockedGuests: BlockedEventGuest[] }) {
  const router = useRouter();
  const headingRef = useRef<HTMLHeadingElement>(null);
  const [clearing, setClearing] = useState<string | null>(null);
  const [feedback, setFeedback] = useState<Feedback | null>(null);
  const [refreshing, startRefresh] = useTransition();
  const pending = clearing !== null || refreshing;

  function refresh() {
    startRefresh(() => {
      router.refresh();
      // In the transition, so the button says "Clearing…" until the refreshed list arrives.
      setClearing(null);
    });
  }

  async function clearBlock({ participantId, label, blockedAt }: BlockedEventGuest) {
    if (pending) return;

    setFeedback(null);
    setClearing(participantId);
    try {
      const response = await fetch(
        `/api/host/events/${encodeURIComponent(eventId)}/blocks/${encodeURIComponent(participantId)}` +
          `?blockedAt=${encodeURIComponent(blockedAt)}`,
        { method: "DELETE" },
      );
      if (!response.ok) {
        const error = await response.json().catch(() => null);
        setFeedback({ type: "error", message: typeof error?.message === "string" ? error.message : failureMessage });
        // The account was blocked again, so show the current list.
        if (response.status === 409) refresh();
        else setClearing(null);
        return;
      }

      setFeedback({ type: "status", message: `Block cleared for ${label}. They can redeem a live invite to rejoin.` });
      // The cleared row disappears, so keep keyboard focus on the list heading.
      headingRef.current?.focus();
      refresh();
    } catch {
      setFeedback({ type: "error", message: failureMessage });
      setClearing(null);
    }
  }

  return (
    <section className="stack invite-panel" aria-labelledby="blocked-guests-heading">
      <h2 id="blocked-guests-heading" ref={headingRef} tabIndex={-1}>Blocked from this event</h2>
      {blockedGuests.length === 0 ? (
        <p>No accounts are blocked from this event.</p>
      ) : (
        <ul className="stack">
          {blockedGuests.map((guest) => (
            <li key={guest.participantId}>
              <span>{guest.label}</span>
              {" · "}
              <span>Blocked {formatBlockedAt(guest.blockedAt)}</span>{" "}
              {/* aria-disabled keeps keyboard focus on the button while a clear runs; clearBlock ignores clicks then. */}
              <button className="button button-secondary" type="button" aria-disabled={pending || undefined}
                aria-label={`Clear block for ${guest.label}`} onClick={() => void clearBlock(guest)}>
                {clearing === guest.participantId ? "Clearing…" : "Clear block"}
              </button>
            </li>
          ))}
        </ul>
      )}
      {feedback?.type === "error" && <p className="error" role="alert">{feedback.message}</p>}
      <div role="status">{feedback?.type === "status" ? feedback.message : ""}</div>
    </section>
  );
}

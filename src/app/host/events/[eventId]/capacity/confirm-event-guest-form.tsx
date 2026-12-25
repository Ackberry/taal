"use client";

import { useRouter } from "next/navigation";
import { useEffect, useState, useTransition, type FormEvent } from "react";

type Feedback = { type: "status" | "error"; message: string };

const failureMessage = "Couldn’t confirm the guest. Try again.";
const clockTime = new Intl.DateTimeFormat("en-US", { hour: "numeric", minute: "2-digit" });

/** When a rate-limited host can try again, in milliseconds since the epoch, or `null` for other failures. */
function readWaitEnd(response: Response): number | null {
  const retryAfter = Number(response.headers.get("retry-after"));
  return response.status === 429 && Number.isSafeInteger(retryAfter) && retryAfter > 0
    ? Date.now() + retryAfter * 1_000
    : null;
}

export default function ConfirmEventGuestForm({ eventId }: { eventId: string }) {
  const router = useRouter();
  const [signIn, setSignIn] = useState("");
  const [feedback, setFeedback] = useState<Feedback | null>(null);
  const [saving, setSaving] = useState(false);
  const [refreshing, startRefresh] = useTransition();
  const pending = saving || refreshing;
  // While the lookup limit's Retry-After runs, submitting is held back and the message stays on screen.
  const [waitUntil, setWaitUntil] = useState<number | null>(null);

  useEffect(() => {
    if (waitUntil === null) return;
    const timer = setTimeout(() => {
      setWaitUntil(null);
      setFeedback({ type: "status", message: "You can add guests again now." });
    }, Math.max(0, waitUntil - Date.now()));
    return () => clearTimeout(timer);
  }, [waitUntil]);

  async function confirmGuest(submission: FormEvent<HTMLFormElement>) {
    submission.preventDefault();
    if (pending || waitUntil !== null) return;

    setFeedback(null);
    setSaving(true);
    try {
      const response = await fetch(`/api/host/events/${eventId}/guests`, {
        method: "POST",
        headers: { "content-type": "application/json" },
        body: JSON.stringify({ signIn: signIn.trim() }),
      });
      if (!response.ok) {
        const waitEnd = readWaitEnd(response);
        if (waitEnd !== null) {
          setWaitUntil(waitEnd);
          // The displayed minute is rounded up so the time shown is never too early.
          const time = clockTime.format(Math.ceil(waitEnd / 60_000) * 60_000);
          setFeedback({ type: "error", message: `Too many guest lookups. You can try again at ${time}.` });
          return;
        }
        const error = await response.json();
        setFeedback({ type: "error", message: error.message ?? failureMessage });
        return;
      }

      setSignIn("");
      setFeedback({ type: "status", message: "Guest confirmed." });
      startRefresh(() => router.refresh());
    } catch {
      setFeedback({ type: "error", message: failureMessage });
    } finally {
      setSaving(false);
    }
  }

  return (
    <form className="stack invite-panel" method="post" aria-labelledby="confirm-guest-heading" onSubmit={confirmGuest}>
      <h2 id="confirm-guest-heading">Add a guest</h2>
      <label htmlFor="guest-sign-in">Guest’s sign-in email or U.S. phone number</label>
      <input id="guest-sign-in" name="signIn" required maxLength={254} autoCapitalize="none" autoComplete="off"
        spellCheck={false} readOnly={pending} value={signIn} onChange={(change) => {
          setSignIn(change.target.value);
          if (waitUntil === null) setFeedback(null);
        }} />
      <button className="button" type="submit" aria-disabled={pending || waitUntil !== null || undefined}>
        {pending ? "Confirming…" : "Confirm guest"}
      </button>
      {feedback?.type === "error" && <p className="error" role="alert">{feedback.message}</p>}
      <div role="status">{feedback?.type === "status" ? feedback.message : ""}</div>
    </form>
  );
}

"use client";

import { useRouter } from "next/navigation";
import { useState, useTransition, type FormEvent } from "react";

type Feedback = { type: "status" | "error"; message: string };

const failureMessage = "Couldn’t confirm the guest. Try again.";

export default function ConfirmEventGuestForm({ eventId }: { eventId: string }) {
  const router = useRouter();
  const [signIn, setSignIn] = useState("");
  const [feedback, setFeedback] = useState<Feedback | null>(null);
  const [saving, setSaving] = useState(false);
  const [refreshing, startRefresh] = useTransition();
  const pending = saving || refreshing;

  async function confirmGuest(submission: FormEvent<HTMLFormElement>) {
    submission.preventDefault();
    if (pending) return;

    setFeedback(null);
    setSaving(true);
    try {
      const response = await fetch(`/api/host/events/${eventId}/guests`, {
        method: "POST",
        headers: { "content-type": "application/json" },
        body: JSON.stringify({ signIn: signIn.trim() }),
      });
      if (!response.ok) {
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
          setFeedback(null);
        }} />
      <button className="button" type="submit" disabled={pending || !signIn.trim()}>
        {pending ? "Confirming…" : "Confirm guest"}
      </button>
      {feedback?.type === "error" && <p className="error" role="alert">{feedback.message}</p>}
      <div role="status">{feedback?.type === "status" ? feedback.message : ""}</div>
    </form>
  );
}

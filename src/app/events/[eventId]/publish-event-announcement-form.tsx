"use client";

import { useRouter } from "next/navigation";
import { useState, useTransition, type FormEvent } from "react";
import { eventAnnouncementMaxLength } from "@/lib/events/event-announcement-input";

export default function PublishEventAnnouncementForm({ eventId }: { eventId: string }) {
  const router = useRouter();
  const [text, setText] = useState("");
  const [submitting, setSubmitting] = useState(false);
  const [refreshing, startRefresh] = useTransition();
  const [error, setError] = useState("");
  const [published, setPublished] = useState(false);
  const pending = submitting || refreshing;

  async function publishAnnouncement(event: FormEvent<HTMLFormElement>) {
    event.preventDefault();
    if (pending) return;

    setError("");
    setPublished(false);
    const announcement = text.trim();
    if (!announcement) {
      setError("Enter an announcement.");
      return;
    }

    setSubmitting(true);
    try {
      const response = await fetch(`/api/events/${encodeURIComponent(eventId)}/announcements`, {
        method: "POST",
        headers: { "content-type": "application/json" },
        body: JSON.stringify({ text: announcement }),
      });
      if (!response.ok) {
        const result = await response.json().catch(() => null);
        setError(result?.message ?? "Couldn’t publish the announcement. Try again.");
        return;
      }
      setText("");
      setPublished(true);
      startRefresh(() => router.refresh());
    } catch {
      setError("Couldn’t publish the announcement. Try again.");
    } finally {
      setSubmitting(false);
    }
  }

  return (
    <form className="stack" method="post" onSubmit={publishAnnouncement}>
      <label htmlFor="event-announcement-text">New announcement</label>
      <textarea
        id="event-announcement-text"
        name="text"
        rows={4}
        value={text}
        required
        maxLength={eventAnnouncementMaxLength}
        readOnly={pending}
        onChange={(event) => {
          setText(event.target.value);
          setError("");
          setPublished(false);
        }}
      />
      <button className="button" type="submit" aria-disabled={pending}>
        {pending ? "Publishing…" : "Publish announcement"}
      </button>
      {error && <p className="error" role="alert">{error}</p>}
      <p role="status">{published ? "Announcement published." : ""}</p>
    </form>
  );
}

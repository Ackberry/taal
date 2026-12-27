"use client";

import Link from "next/link";
import { useRef, useState, type FormEvent } from "react";
import SongRequestCountdown from "@/app/events/[eventId]/song-request-countdown";
import EventStartTime from "../../event-start-time";
import type { SongRequestAvailability } from "@/lib/events/song-request-availability";
import { ambiguousStartMessage, parseLocalDateTime, useBrowserTimeZone, useLocalDateTimeValue } from "@/lib/time/browser-time";

type AvailabilityIssue = { code: string; message: string };

type AvailabilityAction = "toggle" | "schedule" | "clear";

const saveFailure = { code: "song_requests_unavailable", message: "Couldn’t change song requests. Try again." };

/**
 * Lets the event owner close or reopen song requests now, or schedule a closing time. Requests already
 * made stay listed either way.
 */
export default function SongRequestAvailabilityControl(
  { eventId, initial }: { eventId: string; initial: SongRequestAvailability },
) {
  const [availability, setAvailability] = useState(initial);
  const [saving, setSaving] = useState<AvailabilityAction | null>(null);
  const [error, setError] = useState<AvailabilityIssue | null>(null);
  const [invalidTime, setInvalidTime] = useState(false);
  const [status, setStatus] = useState("");
  const [draft, setDraft] = useState<string | null>(null);
  const timeInput = useRef<HTMLInputElement>(null);
  const timeZone = useBrowserTimeZone();
  const savedLocalTime = useLocalDateTimeValue(availability.closesAt);
  const localTime = draft ?? savedLocalTime;
  const pending = saving !== null;
  const progress = saving === "schedule" ? "Saving closing time…" : saving === "clear" ? "Removing closing time…"
    : availability.open ? "Closing song requests…" : "Reopening song requests…";

  async function save(
    action: AvailabilityAction,
    body: { open: boolean } | { closesAt: string | null },
    success: (result: SongRequestAvailability) => string,
  ) {
    setSaving(action);
    setError(null);
    setInvalidTime(false);
    setStatus("");
    try {
      const response = await fetch(`/api/host/events/${encodeURIComponent(eventId)}/song-requests/availability`, {
        method: "PUT",
        headers: { "content-type": "application/json" },
        body: JSON.stringify(body),
      });
      if (!response.ok) {
        const issue = await response.json().catch(() => null);
        setInvalidTime("closesAt" in body && response.status === 400);
        setError(typeof issue?.message === "string" && issue.message ? issue : saveFailure);
        return;
      }
      const result: SongRequestAvailability = await response.json();
      setAvailability(result);
      setDraft(null);
      setStatus(success(result));
    } catch {
      setError(saveFailure);
    } finally {
      setSaving(null);
    }
  }

  function toggle() {
    if (pending) return;
    const open = !availability.open;
    void save("toggle", { open }, (result) => result.open ? "Song requests reopened." : "Song requests closed.");
  }

  function schedule(submission: FormEvent<HTMLFormElement>) {
    submission.preventDefault();
    if (pending) return;
    const time = parseLocalDateTime(localTime);
    if (time.status !== "valid" || time.date.getTime() <= Date.now()) {
      setStatus("");
      setInvalidTime(true);
      setError({
        code: "invalid_closing_time",
        message: time.status === "ambiguous" ? ambiguousStartMessage.replace("start time", "closing time")
          : "Choose a closing date and time in the future.",
      });
      return;
    }
    const wasOpen = availability.open;
    void save("schedule", { closesAt: time.date.toISOString() }, (result) =>
      result.open && !wasOpen ? "Closing time saved. Song requests reopened." : "Closing time saved.");
  }

  function clearSchedule() {
    if (pending) return;
    void save("clear", { closesAt: null }, () => {
      // The remove button leaves with the schedule, so keep keyboard focus in the form.
      timeInput.current?.focus();
      return "Closing time removed.";
    });
  }

  return (
    <section className="stack invite-panel song-request-availability" aria-labelledby="song-request-availability-title">
      <h2 id="song-request-availability-title">Guest requests</h2>
      {availability.open ? (
        <>
          <p className="invite-meta">Confirmed guests can request songs.</p>
          {availability.closesAt && <SongRequestCountdown key={availability.closesAt} closesAt={availability.closesAt} />}
        </>
      ) : (
        <p className="invite-meta">
          Song requests are closed. Guests can’t send new requests.
          {availability.closedAt && (
            <>
              {" "}{availability.closedBy === "schedule" ? "The scheduled closing time passed at " : "You closed them at "}
              <EventStartTime startAt={availability.closedAt} />.
            </>
          )}
          {availability.closedBy === "owner" && availability.closesAt && " Reopening keeps the closing time below."}
        </p>
      )}
      <div>
        {/* aria-disabled keeps keyboard focus on the button while the change saves. */}
        <button className="button button-secondary" type="button" aria-disabled={pending} onClick={toggle}>
          {saving === "toggle" ? (availability.open ? "Closing…" : "Reopening…")
            : availability.open ? "Close song requests" : "Reopen song requests"}
        </button>
      </div>
      <form className="stack" method="post" onSubmit={schedule} aria-labelledby="song-request-schedule-title">
        <h3 id="song-request-schedule-title">Closing time</h3>
        <p className="invite-meta">
          {availability.closesAt ? (
            <>Requests close automatically at <EventStartTime startAt={availability.closesAt} />.</>
          ) : availability.closedBy === "schedule" ? "Saving a new closing time reopens song requests."
            : "No closing time is set."}
        </p>
        <label htmlFor="song-request-closes-at">Close requests at</label>
        <input ref={timeInput} id="song-request-closes-at" name="closesAt" type="datetime-local" required value={localTime}
          aria-invalid={invalidTime}
          aria-describedby={invalidTime ? "song-request-zone song-request-error" : "song-request-zone"}
          onChange={(change) => {
            setDraft(change.target.value);
            setInvalidTime(false);
            setError(null);
            setStatus("");
          }} />
        <p id="song-request-zone" className="invite-meta">Time zone: {timeZone}</p>
        <div className="song-request-schedule-actions">
          <button className="button button-secondary" type="submit" aria-disabled={pending}>
            {saving === "schedule" ? "Saving…" : "Save closing time"}
          </button>
          {availability.closesAt && (
            <button className="button button-secondary" type="button" aria-disabled={pending} onClick={clearSchedule}>
              {saving === "clear" ? "Removing…" : "Remove closing time"}
            </button>
          )}
        </div>
      </form>
      {error && <p id="song-request-error" className="error" role="alert">{error.message}</p>}
      {error?.code === "sign_in_required" && <Link href="/">Sign in to Taal</Link>}
      <p className="invite-meta" role="status">{pending ? progress : status}</p>
    </section>
  );
}

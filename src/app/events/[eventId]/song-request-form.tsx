"use client";

import { useRouter } from "next/navigation";
import { useEffect, useId, useRef, useState, type FormEvent } from "react";
import type { ConfirmedGuestEvent } from "@/lib/events/event-access";
import type { GuestSongRequest } from "@/lib/events/guest-song-requests";
import {
  maxRequesterNameLength, requesterNameProblemMessages, validateRequesterName,
} from "@/lib/events/requester-name";
import type { SpotifyTrack } from "@/lib/spotify/track";
import EventDetailsList from "./event-details-list";

type RequestState =
  | { status: "idle" }
  | { status: "sending" }
  | { status: "sent"; repeated: boolean; saved: GuestSongRequest; event: ConfirmedGuestEvent | null }
  | { status: "failed"; message: string; field: "name" | null; canRetry: boolean };

const unavailableMessage = "Couldn’t send your request. Try again.";

/** Success is shown only for a response that carries the saved request. */
function readSavedRequest(body: unknown): { saved: GuestSongRequest; event: ConfirmedGuestEvent | null } | null {
  if (!body || typeof body !== "object" || !("request" in body)) return null;
  const { request, event } = body as { request: unknown; event?: unknown };
  if (!request || typeof request !== "object") return null;
  const { track, name } = request as Partial<GuestSongRequest>;
  if (typeof name !== "string" || typeof track?.name !== "string" || !Array.isArray(track.artists)) return null;
  const details = event && typeof event === "object" && "details" in event ? event as ConfirmedGuestEvent : null;
  return { saved: request as GuestSongRequest, event: details };
}

function describeSavedTrack({ name, artists }: SpotifyTrack) {
  return artists.length ? `${name} by ${artists.join(", ")}` : name;
}

type SongRequestFormProps = {
  eventId: string;
  track: SpotifyTrack;
  trackLabel: string;
  name: string;
  onNameChange: (name: string) => void;
};

/**
 * Sends the selected track with the guest's first name or nickname. The parent keys this form by track,
 * so choosing another song starts a fresh request while the name carries over.
 */
export default function SongRequestForm({ eventId, track, trackLabel, name, onNameChange }: SongRequestFormProps) {
  const router = useRouter();
  const nameId = useId();
  const hintId = useId();
  const errorId = useId();
  const successHeadingId = useId();
  const nameRef = useRef<HTMLInputElement>(null);
  const successRef = useRef<HTMLElement>(null);
  const [request, setRequest] = useState<RequestState>({ status: "idle" });
  const sent = request.status === "sent";

  useEffect(() => {
    // Move keyboard and screen reader focus to the confirmation once the server has saved the request.
    if (sent) successRef.current?.focus();
  }, [sent]);

  async function send() {
    const checked = validateRequesterName(name);
    if (checked.status !== "valid") {
      setRequest({ status: "failed", message: requesterNameProblemMessages[checked.status], field: "name", canRetry: false });
      nameRef.current?.focus();
      return;
    }

    setRequest({ status: "sending" });
    let next: RequestState;
    try {
      const response = await fetch(`/api/events/${encodeURIComponent(eventId)}/song-requests`, {
        method: "POST",
        headers: { "content-type": "application/json" },
        body: JSON.stringify({ trackId: track.id, name: checked.name }),
        cache: "no-store",
      });
      const body = await response.json().catch(() => null);
      const result = response.ok ? readSavedRequest(body) : null;
      if (result) {
        next = { status: "sent", repeated: response.status === 200, ...result };
        // No details means the guest no longer has confirmed access, so show the current event view.
        if (!result.event) router.refresh();
      } else if (response.ok) {
        next = { status: "failed", message: unavailableMessage, field: null, canRetry: true };
      } else {
        const message = typeof body?.message === "string" ? body.message : unavailableMessage;
        if (response.status === 401 || response.status === 403 ||
            (response.status === 404 && body?.code !== "track_unavailable")) {
          // Access changed since the page loaded, so show the current event view.
          router.refresh();
        }
        next = {
          status: "failed",
          message,
          field: body?.fields?.name ? "name" : null,
          canRetry: response.status === 429 || response.status >= 500,
        };
      }
    } catch {
      next = { status: "failed", message: unavailableMessage, field: null, canRetry: true };
    }
    setRequest(next);
    if (next.status === "failed" && next.field === "name") {
      // The server refused the name, for example after screening. The song stays selected, so the
      // guest can change the name and send the same request again.
      nameRef.current?.focus();
      nameRef.current?.select();
    }
  }

  function handleSubmit(event: FormEvent<HTMLFormElement>) {
    event.preventDefault();
    if (request.status !== "sending") void send();
  }

  const sending = request.status === "sending";
  const nameError = request.status === "failed" && request.field === "name";
  let statusText = "";
  if (request.status === "sending") statusText = `Sending your request for ${trackLabel}…`;
  else if (request.status === "sent") {
    statusText = request.repeated
      ? `You already requested ${trackLabel}.`
      : `Request sent for ${trackLabel}.`;
  }

  return (
    <form className="stack song-request-form" onSubmit={handleSubmit} noValidate>
      <label htmlFor={nameId}>Your first name or nickname</label>
      <p id={hintId} className="track-search-hint">Only the event host sees this name.</p>
      <div className="track-search-controls">
        <input ref={nameRef} id={nameId} name="name" value={name} maxLength={maxRequesterNameLength * 2}
          autoComplete="given-name" enterKeyHint="send" required
          aria-describedby={nameError ? `${hintId} ${errorId}` : hintId} aria-invalid={nameError || undefined}
          onChange={(event) => {
            onNameChange(event.target.value);
            if (request.status !== "sending") setRequest({ status: "idle" });
          }} />
        <button className="button" type="submit" aria-disabled={sending || undefined}>
          {sending ? "Sending…" : "Request this song"}
        </button>
      </div>
      <p className="track-search-status" role="status">{statusText}</p>
      {request.status === "sent" && (
        <section ref={successRef} className="song-request-success stack" tabIndex={-1}
          aria-labelledby={successHeadingId}>
          <h3 id={successHeadingId}>{request.repeated ? "Already requested" : "Request sent to the host"}</h3>
          <dl>
            <dt>Song</dt>
            <dd>{describeSavedTrack(request.saved.track)}</dd>
            <dt>Requested as</dt>
            <dd>{request.saved.name}</dd>
          </dl>
          {request.event ? (
            <>
              <h4>Event details</h4>
              <EventDetailsList details={request.event.details} />
            </>
          ) : <p>Event details aren’t available right now.</p>}
        </section>
      )}
      {request.status === "failed" && (
        <p id={errorId} className="error" role="alert">{request.message}</p>
      )}
      {request.status === "failed" && request.canRetry && (
        <button className="button button-secondary" type="button" onClick={() => {
          // The retry button unmounts while sending, so keep keyboard focus in the form.
          nameRef.current?.focus();
          void send();
        }}>
          Try again
        </button>
      )}
    </form>
  );
}

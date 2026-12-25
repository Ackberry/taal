"use client";

import { useRouter } from "next/navigation";
import {
  createContext, useContext, useEffect, useId, useLayoutEffect, useRef, useState, type FormEvent, type ReactNode, type Ref,
} from "react";
import type { ConfirmedGuestEvent } from "@/lib/events/event-access";
import type { GuestSongRequest } from "@/lib/events/guest-song-requests";
import {
  maxRequesterNameLength, requesterNameProblemMessages, validateRequesterName,
} from "@/lib/events/requester-name";
import type { SpotifyTrack } from "@/lib/spotify/track";
import EventDetailsList from "./event-details-list";

type SentRequest = { status: "sent"; repeated: boolean; saved: GuestSongRequest; event: ConfirmedGuestEvent | null };

type RequestState =
  | { status: "idle" }
  | { status: "sending" }
  | SentRequest
  // `waitUntil` holds back the retry button until a rate limit's Retry-After has passed.
  | { status: "failed"; message: string; field: "name" | null; canRetry: boolean; waitUntil?: number };

/** A result that arrived after requests closed and the form was removed. */
export type LateRequestResult = SentRequest | { status: "failed"; message: string };

/** Lets the section around the form keep a result that would otherwise go away with the form. */
export const SongRequestResults = createContext<{
  /** The confirmation on screen now, or `null` when none is. */
  onConfirmationChange: (sent: SentRequest | null) => void;
  onLateResult: (result: LateRequestResult) => void;
}>({ onConfirmationChange: () => {}, onLateResult: () => {} });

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

export function SongRequestConfirmation({ sent, ref, children }: {
  sent: SentRequest;
  ref?: Ref<HTMLElement>;
  children?: ReactNode;
}) {
  const headingId = useId();
  return (
    <section ref={ref} className="song-request-success stack" tabIndex={-1} aria-labelledby={headingId}>
      <h3 id={headingId}>{sent.repeated ? "Already requested" : "Request sent to the host"}</h3>
      <dl>
        <dt>Song</dt>
        <dd>{describeSavedTrack(sent.saved.track)}</dd>
        <dt>Requested as</dt>
        <dd>{sent.saved.name}</dd>
      </dl>
      {children}
    </section>
  );
}

type SongRequestFormProps = {
  eventId: string;
  /** The track ID to request: the pasted link's ID, or the chosen search result's. */
  trackId: string;
  trackLabel: string;
  name: string;
  onNameChange: (name: string) => void;
};

/**
 * Sends the selected track with the guest's first name or nickname. The parent keys this form by track,
 * so choosing another song starts a fresh request while the name carries over.
 */
export default function SongRequestForm({ eventId, trackId, trackLabel, name, onNameChange }: SongRequestFormProps) {
  const router = useRouter();
  const nameId = useId();
  const hintId = useId();
  const errorId = useId();
  const nameRef = useRef<HTMLInputElement>(null);
  const successRef = useRef<HTMLElement>(null);
  const [request, setRequest] = useState<RequestState>({ status: "idle" });
  const sent = request.status === "sent";
  const { onConfirmationChange, onLateResult } = useContext(SongRequestResults);
  const mounted = useRef(false);

  useLayoutEffect(() => {
    mounted.current = true;
    return () => {
      mounted.current = false;
    };
  }, []);

  useLayoutEffect(() => {
    if (request.status !== "sent") return;
    onConfirmationChange(request);
    return () => onConfirmationChange(null);
  }, [request, onConfirmationChange]);

  useEffect(() => {
    // Move keyboard and screen reader focus to the confirmation once the server has saved the request.
    if (sent) successRef.current?.focus();
  }, [sent]);

  // While a rate limit's Retry-After runs, submitting is blocked even if the guest edits the name, so
  // repeated clicks don't spend the shared lookup budget. Clearing it announces that the guest can retry.
  const [waitUntil, setWaitUntil] = useState<number | null>(null);

  useEffect(() => {
    if (waitUntil === null) return;
    const timer = setTimeout(() => {
      setWaitUntil(null);
      setRequest((current) => current.status === "failed" && current.waitUntil !== undefined
        ? { ...current, message: "You can try again now.", waitUntil: undefined }
        : current);
    }, Math.max(0, waitUntil - Date.now()));
    return () => clearTimeout(timer);
  }, [waitUntil]);

  async function send() {
    const checked = validateRequesterName(name);
    if (checked.status !== "valid") {
      setRequest({ status: "failed", message: requesterNameProblemMessages[checked.status], field: "name", canRetry: false });
      nameRef.current?.focus();
      return;
    }

    setRequest({ status: "sending" });
    let next: RequestState;
    // Without a clear answer from the server, the request may or may not have been saved.
    let refused = false;
    try {
      const response = await fetch(`/api/events/${encodeURIComponent(eventId)}/song-requests`, {
        method: "POST",
        headers: { "content-type": "application/json" },
        body: JSON.stringify({ trackId, name: checked.name }),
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
        refused = response.status < 500;
        const message = typeof body?.message === "string" ? body.message : unavailableMessage;
        if (response.status === 401 || response.status === 403 ||
            (response.status === 404 && body?.code !== "track_unavailable") ||
            body?.code === "song_requests_closed") {
          // Access or availability changed since the page loaded, so show the current event view.
          router.refresh();
        }
        const retryAfter = Number(response.headers.get("retry-after"));
        next = {
          status: "failed",
          message,
          field: body?.fields?.name ? "name" : null,
          canRetry: response.status === 429 || response.status >= 500,
          // The selected song and name stay, so the guest can send the same request after the wait.
          ...(response.status === 429 && Number.isSafeInteger(retryAfter) && retryAfter > 0 &&
            { waitUntil: Date.now() + retryAfter * 1_000 }),
        };
      }
    } catch {
      next = { status: "failed", message: unavailableMessage, field: null, canRetry: true };
    }
    if (!mounted.current) {
      onLateResult(next.status === "sent" ? next : {
        status: "failed",
        message: refused ? `Your request for ${trackLabel} wasn’t sent.` : `We couldn’t confirm your request for ${trackLabel}.`,
      });
      return;
    }
    setRequest(next);
    if (next.status === "failed" && next.waitUntil !== undefined) setWaitUntil(next.waitUntil);
    if (next.status === "failed" && next.field === "name") {
      // The server refused the name, for example after screening. The song stays selected, so the
      // guest can change the name and send the same request again.
      nameRef.current?.focus();
      nameRef.current?.select();
    }
  }

  function handleSubmit(event: FormEvent<HTMLFormElement>) {
    event.preventDefault();
    if (request.status !== "sending" && waitUntil === null) void send();
  }

  const sending = request.status === "sending";
  const waiting = waitUntil !== null;
  const nameError = request.status === "failed" && request.field === "name";
  let statusText = "";
  // Once sent, focus moves to the confirmation, whose heading states the outcome, so the status
  // line stays empty instead of announcing it a second time.
  if (request.status === "sending") statusText = `Sending your request for ${trackLabel}…`;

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
            // Keep a rate limit's message on screen until its wait ends.
            if (request.status !== "sending" && waitUntil === null) setRequest({ status: "idle" });
          }} />
        <button className="button" type="submit" aria-disabled={sending || waiting || undefined}>
          {sending ? "Sending…" : "Request this song"}
        </button>
      </div>
      <p className="track-search-status" role="status">{statusText}</p>
      {request.status === "sent" && (
        <SongRequestConfirmation ref={successRef} sent={request}>
          {request.event ? (
            <>
              <h4>Event details</h4>
              <EventDetailsList details={request.event.details} />
            </>
          ) : <p>Event details aren’t available right now.</p>}
        </SongRequestConfirmation>
      )}
      {request.status === "failed" && (
        <p id={errorId} className="error" role="alert">{request.message}</p>
      )}
      {request.status === "failed" && request.canRetry && request.waitUntil === undefined && (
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

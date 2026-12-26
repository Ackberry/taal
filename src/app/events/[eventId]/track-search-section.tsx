"use client";

import { useRouter } from "next/navigation";
import { useEffect, useId, useRef, useState, type FormEvent } from "react";
import { isTrackQueryError } from "@/lib/forms/field-errors";
import type { SpotifyTrack } from "@/lib/spotify/track";
import {
  looksLikeTrackLink, maxTrackLinkLength, parseSpotifyTrackLink, trackLinkProblemMessages,
} from "@/lib/spotify/track-link";
import SongRequestCountdown from "./song-request-countdown";
import SongRequestForm from "./song-request-form";

const maxQueryLength = 100;

/** `link` lookups resolve one pasted Spotify track link; `search` lookups search by title or artist. */
type LookupSource = "search" | "link";

type SearchState =
  | { status: "idle" }
  | { status: "loading"; query: string; source: LookupSource }
  // `linkTrackId` is the ID in a pasted link. Spotify can answer it with a copy under another ID.
  | { status: "results"; query: string; source: LookupSource; tracks: SpotifyTrack[]; linkTrackId?: string }
  // `invalid` marks errors about the text itself, which the search field links to. Service failures, rate
  // limits, and songs Spotify doesn't have leave the field valid.
  | { status: "failed"; query: string; message: string; canRetry: boolean; invalid: boolean };

type LookupRequest = { source: LookupSource; path: string; linkTrackId?: string };

function lookupRequest(eventId: string, text: string): LookupRequest | { error: string } {
  const base = `/api/events/${encodeURIComponent(eventId)}`;
  if (looksLikeTrackLink(text)) {
    // Check the link locally first; the server parses it again and never fetches it.
    const link = parseSpotifyTrackLink(text);
    if (link.status !== "track") return { error: trackLinkProblemMessages[link.status] };
    return { source: "link", path: `${base}/track-link?${new URLSearchParams({ url: text })}`, linkTrackId: link.id };
  }
  // The server collapses whitespace before checking the length, so do the same here.
  if (text.replace(/\s+/g, " ").length > maxQueryLength) {
    return { error: `Enter a song title or artist of up to ${maxQueryLength} characters.` };
  }
  return { source: "search", path: `${base}/track-search?${new URLSearchParams({ q: text })}` };
}

function describeTrack(track: SpotifyTrack) {
  return track.artists.length ? `${track.name} by ${track.artists.join(", ")}` : track.name;
}

function formatDuration(durationMs: number) {
  const seconds = Math.round(durationMs / 1_000);
  return `${Math.floor(seconds / 60)}:${String(seconds % 60).padStart(2, "0")}`;
}

/** `closesAt` is the scheduled closing time for song requests, or `null` without an active schedule. */
export default function TrackSearchSection({ eventId, closesAt }: { eventId: string; closesAt: string | null }) {
  const router = useRouter();
  const inputId = useId();
  const hintId = useId();
  const errorId = useId();
  const latestRequest = useRef<{ controller: AbortController; query: string } | null>(null);
  const inputRef = useRef<HTMLInputElement>(null);
  const statusRef = useRef<HTMLParagraphElement>(null);
  const errorRef = useRef<HTMLDivElement>(null);
  const resultsRef = useRef<HTMLFieldSetElement>(null);
  const requestFormRef = useRef<HTMLDivElement>(null);
  const pendingScroll = useRef<"status" | "error" | "results" | "selection" | null>(null);
  const [query, setQuery] = useState("");
  const [search, setSearch] = useState<SearchState>({ status: "idle" });
  // Counts lookups. The alert takes it as its key, so the same message is announced again on each press.
  const [attempt, setAttempt] = useState(0);
  const [selected, setSelected] = useState<SpotifyTrack | null>(null);
  // Kept across selections so a guest requesting several songs types their name once.
  const [requesterName, setRequesterName] = useState("");

  useEffect(() => {
    const kind = pendingScroll.current;
    if (!kind) return;
    const target = kind === "error" ? errorRef.current
      : kind === "selection" ? requestFormRef.current
      : kind === "results" ? resultsRef.current
      : statusRef.current;
    if (!target) return;
    pendingScroll.current = null;
    // Wait until React commits the outcome so the entire error, retry button, or request form fits on screen.
    target.scrollIntoView({ block: "nearest" });
  }, [search, selected]);

  async function runSearch(text: string) {
    const trimmed = text.trim();
    // Ignore repeat submits of the same query or link while it is already in flight (even before React re-renders).
    if (trimmed && latestRequest.current?.query === trimmed) return;

    // A new lookup replaces the previous choice, so a failed or unavailable link never leaves a stale selection.
    setSelected(null);
    setAttempt((previous) => previous + 1);
    if (!trimmed) {
      pendingScroll.current = "error";
      setSearch({ status: "failed", query: text, message: "Enter a song title, artist, or Spotify link.", canRetry: false, invalid: true });
      return;
    }

    latestRequest.current?.controller.abort();
    const request = lookupRequest(eventId, trimmed);
    if ("error" in request) {
      latestRequest.current = null;
      pendingScroll.current = "error";
      setSearch({ status: "failed", query: trimmed, message: request.error, canRetry: false, invalid: true });
      return;
    }
    const { source, linkTrackId } = request;
    const controller = new AbortController();
    latestRequest.current = { controller, query: trimmed };
    setSearch({ status: "loading", query: trimmed, source });

    let next: SearchState;
    let linkedTrack: SpotifyTrack | null = null;
    try {
      const response = await fetch(request.path, { signal: controller.signal, cache: "no-store" });
      if (response.ok) {
        const body = await response.json();
        if (source === "link") {
          linkedTrack = body?.track ?? null;
          next = linkedTrack
            ? { status: "results", query: trimmed, source, tracks: [linkedTrack], linkTrackId }
            : { status: "failed", query: trimmed, message: "Song search is unavailable right now. Try again.", canRetry: true, invalid: false };
        } else {
          next = { status: "results", query: trimmed, source, tracks: Array.isArray(body?.tracks) ? body.tracks : [] };
        }
      } else {
        const body = await response.json().catch(() => null);
        const message = typeof body?.message === "string" ? body.message : null;
        // A missing track is about the link, not the guest's access to the event.
        if (response.status === 401 || response.status === 403 ||
            (response.status === 404 && body?.code !== "track_unavailable")) {
          // Access changed since the page loaded, so show the current event view.
          router.refresh();
        }
        next = {
          status: "failed",
          query: trimmed,
          message: message ?? "Song search is unavailable right now. Try again.",
          canRetry: response.status === 429 || response.status >= 500,
          invalid: isTrackQueryError(response.status, body?.code),
        };
      }
    } catch {
      if (controller.signal.aborted) return;
      next = { status: "failed", query: trimmed, message: "Song search is unavailable right now. Try again.", canRetry: true, invalid: false };
    }
    if (latestRequest.current?.controller !== controller) return;
    latestRequest.current = null;
    pendingScroll.current = next.status === "failed" ? "error"
      : linkedTrack ? "selection"
      : next.tracks.length > 0 ? "results"
      : "status";
    setSearch(next);
    // A resolved link has exactly one song, so select it the same way as choosing a search result.
    if (linkedTrack) setSelected(linkedTrack);
  }

  function handleSubmit(event: FormEvent<HTMLFormElement>) {
    event.preventDefault();
    void runSearch(query);
  }

  const loading = search.status === "loading";
  const queryError = search.status === "failed" && search.invalid;
  const tracks = search.status === "results" ? search.tracks : [];
  let statusText = "";
  if (search.status === "loading") {
    statusText = search.source === "link"
      ? "Finding the song from your Spotify link…"
      : `Searching for “${search.query}”…`;
  } else if (search.status === "results") {
    const count = search.tracks.length;
    statusText = search.source === "link"
      ? `Found ${describeTrack(search.tracks[0])} from your Spotify link. It’s selected.`
      : count
        ? `${count} ${count === 1 ? "song" : "songs"} found for “${search.query}”.`
        : `No songs matched “${search.query}”. Try a different title or artist.`;
  }

  return (
    <section aria-labelledby="event-track-search" className="track-search">
      <h2 id="event-track-search">Request a song</h2>
      {closesAt && <SongRequestCountdown key={closesAt} closesAt={closesAt} />}
      <form className="stack" role="search" onSubmit={handleSubmit}>
        <label htmlFor={inputId}>Song title, artist, or Spotify link</label>
        <p id={hintId} className="track-search-hint">Paste a track link from Spotify’s Share menu to pick that song.</p>
        <div className="track-search-controls">
          <input ref={inputRef} id={inputId} type="search" name="q" value={query} maxLength={maxTrackLinkLength}
            aria-describedby={queryError ? `${hintId} ${errorId}` : hintId} aria-invalid={queryError || undefined} autoComplete="off" autoCapitalize="off" spellCheck={false} enterKeyHint="search"
            onChange={(event) => setQuery(event.target.value)} />
          <button className="button" type="submit" aria-disabled={loading || undefined}>
            {loading ? "Searching…" : "Search"}
          </button>
        </div>
      </form>
      <p ref={statusRef} className="track-search-status" role="status">{statusText}</p>
      {search.status === "failed" && (
        <div ref={errorRef} className="stack">
          <p key={attempt} id={errorId} className="error" role="alert">{search.message}</p>
          {search.canRetry && (
            <button className="button button-secondary" type="button" onClick={() => {
              // The retry button unmounts while searching, so keep keyboard focus on the search field.
              inputRef.current?.focus();
              void runSearch(search.query);
            }}>
              Try again
            </button>
          )}
        </div>
      )}
      {tracks.length > 0 && (
        <fieldset ref={resultsRef} className="track-search-results">
          <legend>{search.status === "results" && search.source === "link" ? "Song from your link" : "Choose a song"}</legend>
          <ul>
            {tracks.map((track) => (
              <li key={track.id}>
                <label className="track-option">
                  <input type="radio" name="track" value={track.id} checked={selected?.id === track.id}
                    onChange={() => setSelected(track)} />
                  {track.imageUrl ? (
                    // Spotify serves catalog artwork from its own image CDN.
                    // eslint-disable-next-line @next/next/no-img-element
                    <img src={track.imageUrl} alt="" width={48} height={48} loading="lazy" decoding="async" />
                  ) : <span className="track-option-placeholder" aria-hidden="true" />}
                  <span className="track-option-copy">
                    <span className="track-option-name">{track.name}</span>
                    <span>{track.artists.join(", ") || "Unknown artist"}</span>
                    {(track.album || track.durationMs !== null) && (
                      <span className="track-option-meta">
                        {[track.album, track.durationMs !== null ? formatDuration(track.durationMs) : null]
                          .filter(Boolean).join(" · ")}
                      </span>
                    )}
                  </span>
                </label>
              </li>
            ))}
          </ul>
        </fieldset>
      )}
      {selected && (
        <>
          <p className="track-search-selection">
            <strong>Selected:</strong> {describeTrack(selected)}{" "}
            <a href={selected.url} target="_blank" rel="noopener noreferrer">Open in Spotify (new tab)</a>
          </p>
          {/* Request the pasted ID, so the server can link a relinked copy to the song the guest asked for. */}
          <div ref={requestFormRef}>
            <SongRequestForm key={selected.id} eventId={eventId} trackLabel={describeTrack(selected)}
              trackId={search.status === "results" && search.linkTrackId ? search.linkTrackId : selected.id}
              name={requesterName} onNameChange={setRequesterName} />
          </div>
        </>
      )}
    </section>
  );
}

"use client";

import { useRouter } from "next/navigation";
import { useId, useRef, useState, type FormEvent } from "react";
import type { SpotifyTrack } from "@/lib/spotify/track";

const maxQueryLength = 100;

type SearchState =
  | { status: "idle" }
  | { status: "loading"; query: string }
  | { status: "results"; query: string; tracks: SpotifyTrack[] }
  | { status: "failed"; query: string; message: string; canRetry: boolean };

function describeTrack(track: SpotifyTrack) {
  return track.artists.length ? `${track.name} by ${track.artists.join(", ")}` : track.name;
}

function formatDuration(durationMs: number) {
  const seconds = Math.round(durationMs / 1_000);
  return `${Math.floor(seconds / 60)}:${String(seconds % 60).padStart(2, "0")}`;
}

async function readFailure(response: Response) {
  const body = await response.json().catch(() => null);
  return typeof body?.message === "string" ? body.message : null;
}

export default function TrackSearchSection({ eventId }: { eventId: string }) {
  const router = useRouter();
  const inputId = useId();
  const latestRequest = useRef<AbortController | null>(null);
  const inputRef = useRef<HTMLInputElement>(null);
  const [query, setQuery] = useState("");
  const [search, setSearch] = useState<SearchState>({ status: "idle" });
  const [selected, setSelected] = useState<SpotifyTrack | null>(null);

  async function runSearch(text: string) {
    const trimmed = text.trim();
    if (!trimmed) {
      setSearch({ status: "failed", query: text, message: "Enter a song title or artist.", canRetry: false });
      return;
    }

    latestRequest.current?.abort();
    const controller = new AbortController();
    latestRequest.current = controller;
    setSearch({ status: "loading", query: trimmed });

    let next: SearchState;
    try {
      const response = await fetch(
        `/api/events/${encodeURIComponent(eventId)}/track-search?${new URLSearchParams({ q: trimmed })}`,
        { signal: controller.signal, cache: "no-store" },
      );
      if (response.ok) {
        const body = await response.json();
        next = { status: "results", query: trimmed, tracks: Array.isArray(body?.tracks) ? body.tracks : [] };
      } else {
        const message = await readFailure(response);
        if (response.status === 401 || response.status === 403 || response.status === 404) {
          // Access changed since the page loaded, so show the current event view.
          router.refresh();
        }
        next = {
          status: "failed",
          query: trimmed,
          message: message ?? "Song search is unavailable right now. Try again.",
          canRetry: response.status === 429 || response.status >= 500,
        };
      }
    } catch {
      if (controller.signal.aborted) return;
      next = { status: "failed", query: trimmed, message: "Song search is unavailable right now. Try again.", canRetry: true };
    }
    if (latestRequest.current !== controller) return;
    latestRequest.current = null;
    setSearch(next);
  }

  function handleSubmit(event: FormEvent<HTMLFormElement>) {
    event.preventDefault();
    void runSearch(query);
  }

  const loading = search.status === "loading";
  const tracks = search.status === "results" ? search.tracks : [];
  const statusText = search.status === "loading"
    ? `Searching for “${search.query}”…`
    : search.status === "results"
      ? search.tracks.length
        ? `${search.tracks.length} ${search.tracks.length === 1 ? "song" : "songs"} found for “${search.query}”.`
        : `No songs matched “${search.query}”. Try a different title or artist.`
      : "";

  return (
    <section aria-labelledby="event-track-search" className="track-search">
      <h2 id="event-track-search">Find a song</h2>
      <form className="stack" role="search" onSubmit={handleSubmit}>
        <label htmlFor={inputId}>Song title or artist</label>
        <div className="track-search-controls">
          <input ref={inputRef} id={inputId} type="search" name="q" value={query} maxLength={maxQueryLength}
            autoComplete="off" enterKeyHint="search" onChange={(event) => setQuery(event.target.value)} />
          <button className="button" type="submit">
            {loading ? "Searching…" : "Search"}
          </button>
        </div>
      </form>
      <p className="track-search-status" role="status">{statusText}</p>
      {search.status === "failed" && (
        <div className="stack">
          <p className="error" role="alert">{search.message}</p>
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
        <fieldset className="track-search-results">
          <legend>Choose a song</legend>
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
        <p className="track-search-selection">
          <strong>Selected:</strong> {describeTrack(selected)}{" "}
          <a href={selected.url} target="_blank" rel="noopener noreferrer">Open in Spotify (new tab)</a>
        </p>
      )}
    </section>
  );
}

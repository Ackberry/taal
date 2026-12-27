"use client";

import Link from "next/link";
import { useEffect, useRef, useState, type FormEvent } from "react";
import type { HostEventPlaylist } from "@/lib/events/host-event-playlist";
import { isPlaylistChoiceError } from "@/lib/forms/field-errors";
import type { PlaylistSummary, SpotifyPlaylistTrack } from "@/lib/spotify/playlists";

/** `field` is set when the issue is about the chosen playlist, which the playlist list then links to. */
type PlaylistIssue = { code: string; message: string; field?: "playlist" };
type PlaylistState = Omit<Awaited<ReturnType<HostEventPlaylist["read"]>>, "eventName" | "warning"> & {
  warning: PlaylistIssue | null;
};

const loadFailure = { code: "events_unavailable", message: "Couldn’t load Spotify playlists. Try again." };
const saveFailure = { code: "events_unavailable", message: "Couldn’t save the playlist. Try again." };
const refreshFailure = { code: "events_unavailable", message: "Couldn’t refresh the tracklist. Try again." };

/** Reads `{ onPlaylist }` from the owner count API, or `null` when the response is unusable. */
function readPlaylistCounts(body: unknown): Record<string, number> | null {
  const rows = body && typeof body === "object" && "onPlaylist" in body ? body.onPlaylist : null;
  if (!Array.isArray(rows)) return null;
  const counts: Record<string, number> = {};
  for (const row of rows) {
    if (typeof row?.trackId !== "string" || !Number.isSafeInteger(row.requestCount) || row.requestCount < 0) return null;
    counts[row.trackId] = row.requestCount;
  }
  return counts;
}

type PickerProps = {
  eventId: string;
  initial: PlaylistState;
  /** Guest request counts for tracks on the playlist when the page loaded, keyed by track ID. */
  initialRequestCounts: Record<string, number>;
};

export default function SpotifyPlaylistPicker({ eventId, initial, initialRequestCounts }: PickerProps) {
  const [requestCounts, setRequestCounts] = useState(initialRequestCounts);
  // Each tracklist change takes a new number, so a late count read for an earlier tracklist is ignored.
  const countRead = useRef(0);
  const [savedPlaylist, setSavedPlaylist] = useState(initial.savedPlaylist);
  const [tracklist, setTracklist] = useState(initial.tracklist);
  const [choices, setChoices] = useState(initial.choices);
  const [warning, setWarning] = useState(initial.warning);
  const [error, setError] = useState<PlaylistIssue | null>(null);
  const [selectedId, setSelectedId] = useState("");
  const [pending, setPending] = useState<"load" | "save" | "refresh" | null>(null);
  const [status, setStatus] = useState("");
  const issueAlert = useRef<HTMLParagraphElement>(null);
  // Set while a playlist load runs. The load button is removed when Spotify or Taal needs a new sign-in.
  const loadedFromButton = useRef(false);

  const endpoint = `/api/host/events/${eventId}/spotify-playlist`;
  const nextOffset = choices?.nextOffset ?? null;
  const issue = error ?? warning;
  const needsSpotify = issue?.code === "spotify_reconnect_required";
  const needsSignIn = issue?.code === "sign_in_required";
  const playlistError = error?.field === "playlist";
  const canSave = !pending && !needsSpotify && !needsSignIn && Boolean(selectedId) && selectedId !== savedPlaylist?.id;

  // When a load ends by removing its own button, move focus to the message that says what to do next, so
  // it doesn't fall to the page body.
  useEffect(() => {
    if (pending || !loadedFromButton.current) return;
    loadedFromButton.current = false;
    if ((needsSpotify || needsSignIn) && document.activeElement === document.body) issueAlert.current?.focus();
  }, [pending, needsSpotify, needsSignIn]);

  async function loadChoices(offset: number) {
    if (pending) return;
    loadedFromButton.current = true;
    setPending("load");
    setError(null);
    setStatus("");

    try {
      const response = await fetch(`${endpoint}?offset=${offset}`);
      if (!response.ok) {
        setError(await response.json());
        return;
      }
      const result: PlaylistState = await response.json();
      setSavedPlaylist(result.savedPlaylist);
      setTracklist(result.tracklist);

      if (offset === 0) {
        setChoices(result.choices);
        setWarning(result.warning);
        setSelectedId("");
      } else if (result.choices) {
        const { playlists, nextOffset } = result.choices;
        const merged = new Map([...(choices?.playlists ?? []), ...playlists].map((playlist) => [playlist.id, playlist]));
        setChoices({ playlists: [...merged.values()], nextOffset });
      } else {
        setError(result.warning ?? loadFailure);
      }
      if (result.choices) {
        setStatus(offset === 0 ? "Playlists reloaded." : "Playlist choices updated.");
      }
    } catch {
      setError(loadFailure);
    } finally {
      setPending(null);
    }
  }

  /** Drops counts that may belong to an earlier tracklist. */
  function clearRequestCounts() {
    countRead.current += 1;
    setRequestCounts({});
  }

  /**
   * Rereads counts from Taal after the tracklist changed, without contacting Spotify. A failed read leaves
   * the tracklist without counts rather than showing counts for an earlier playlist.
   */
  async function reloadRequestCounts() {
    clearRequestCounts();
    const read = countRead.current;
    try {
      const response = await fetch(`/api/host/events/${eventId}/track-requests`, { cache: "no-store" });
      const counts = response.ok ? readPlaylistCounts(await response.json()) : null;
      if (counts && read === countRead.current) setRequestCounts(counts);
    } catch {
      // Keep showing the tracklist without counts.
    }
  }

  /** `failurePrefix` keeps an earlier success, such as a saved playlist, in the same message as a failed sync. */
  async function syncTracklist(playlistId: string, successMessage: string, failurePrefix = "") {
    const fail = ({ code, message }: PlaylistIssue) => {
      setStatus("");
      setError({ code, message: failurePrefix + message });
    };
    setPending("refresh");
    try {
      const response = await fetch(endpoint, {
        method: "POST",
        headers: { "content-type": "application/json" },
        body: JSON.stringify({ playlistId }),
      });
      if (!response.ok) {
        fail(await response.json());
        return;
      }
      const result: { tracklist: SpotifyPlaylistTrack[] } = await response.json();
      setTracklist(result.tracklist);
      setWarning(null);
      setStatus(successMessage);
      void reloadRequestCounts();
    } catch {
      fail(refreshFailure);
    }
  }

  async function refreshTracklist() {
    if (!savedPlaylist || pending) return;
    setError(null);
    setStatus("");
    try {
      await syncTracklist(savedPlaylist.id, "Tracklist refreshed.");
    } finally {
      setPending(null);
    }
  }

  async function savePlaylist(event: FormEvent<HTMLFormElement>) {
    event.preventDefault();
    if (!canSave) return;
    setPending("save");
    setError(null);
    setStatus("");
    try {
      const response = await fetch(endpoint, {
        method: "PATCH",
        headers: { "content-type": "application/json" },
        body: JSON.stringify({ playlistId: selectedId }),
      });
      if (!response.ok) {
        const body = await response.json();
        // Only a chosen playlist that Spotify no longer offers is about the choice. Failures leave it valid.
        setError(isPlaylistChoiceError(body?.code) ? { ...body, field: "playlist" } : { ...body, field: undefined });
        return;
      }
      const result: { savedPlaylist: PlaylistSummary } = await response.json();
      setSavedPlaylist(result.savedPlaylist);
      setTracklist(null);
      clearRequestCounts();
      setSelectedId("");
      setWarning(null);
      setStatus("Playlist saved.");
      await syncTracklist(result.savedPlaylist.id, "Playlist saved and tracklist synced.", "Playlist saved. ");
    } catch {
      setError(saveFailure);
    } finally {
      setPending(null);
    }
  }

  return (
    <section className="stack invite-panel spotify-playlist-picker" aria-labelledby="linked-playlist">
      <div>
        <h2 id="linked-playlist">Linked playlist</h2>
        <p className="invite-meta">{savedPlaylist ? savedPlaylist.name || "Untitled playlist" : "No playlist linked."}</p>
      </div>

      {issue && <p id="event-spotify-playlist-error" className="error" role="alert" ref={issueAlert} tabIndex={-1}>{issue.message}</p>}
      {needsSpotify && <Link href="/host/events#host-spotify-title">Manage Spotify connection</Link>}
      {needsSignIn && <Link href="/">Sign in to Taal</Link>}

      {choices && (choices.playlists.length ? (
        <form className="stack" method="post" onSubmit={savePlaylist}>
          <label htmlFor="event-spotify-playlist">Choose a playlist you own</label>
          <select
            id="event-spotify-playlist"
            name="playlistId"
            required
            value={selectedId}
            aria-invalid={playlistError || undefined}
            aria-describedby={playlistError ? "event-spotify-playlist-error" : undefined}
            disabled={pending !== null || needsSpotify || needsSignIn}
            onChange={(event) => {
              setSelectedId(event.target.value);
              setError(null);
              setStatus("");
            }}
          >
            <option value="">Select a playlist</option>
            {choices.playlists.map(({ id, name }) => (
              <option key={id} value={id}>{name || "Untitled playlist"}{id === savedPlaylist?.id ? " (linked)" : ""}</option>
            ))}
          </select>
          <button className="button" type="submit" aria-disabled={!canSave} data-idle={!pending || undefined}>
            {pending === "save" ? "Saving…" : "Save playlist"}
          </button>
        </form>
      ) : (
        <p className="invite-meta">
          {nextOffset === null
            ? "No owned playlists found. Create a playlist in Spotify, then reload your playlists."
            : "No owned playlists found on this page. Load more playlists to keep looking."}
        </p>
      ))}

      {!needsSpotify && !needsSignIn && (
        <button
          className="button button-secondary"
          type="button"
          aria-disabled={pending !== null}
          onClick={() => loadChoices(nextOffset ?? 0)}
        >
          {pending === "load" ? "Loading…" : nextOffset === null ? "Reload playlists" : "Load more playlists"}
        </button>
      )}
      <div className="invite-meta" role="status">{status}</div>
      {savedPlaylist && (
        <div className="stack">
          <h3>Tracklist</h3>
          <button
            className="button button-secondary"
            type="button"
            aria-disabled={pending !== null}
            onClick={refreshTracklist}
          >
            {pending === "refresh" ? "Refreshing tracklist…" : "Refresh tracklist"}
          </button>
          {tracklist === null ? (
            <p className="invite-meta">
              {pending === "refresh" ? "Loading tracks from Spotify…" : "Tracklist unavailable. Refresh to load tracks from Spotify."}
            </p>
          ) : tracklist.length === 0 ? (
            <p className="invite-meta">No tracks on this playlist.</p>
          ) : (
            <ol className="spotify-tracklist">
              {tracklist.map(({ id, name, artists }) => {
                const requests = requestCounts[id] ?? 0;
                return (
                  <li key={id}>
                    <div>{name || "Untitled track"}</div>
                    {artists.length > 0 && <div className="invite-meta">{artists.join(", ")}</div>}
                    {requests > 0 && (
                      <div className="invite-meta">{`${requests} ${requests === 1 ? "guest request" : "guest requests"}`}</div>
                    )}
                  </li>
                );
              })}
            </ol>
          )}
        </div>
      )}
    </section>
  );
}

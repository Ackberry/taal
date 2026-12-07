"use client";

import Link from "next/link";
import { useState, type FormEvent } from "react";
import type { HostEventPlaylist } from "@/lib/events/host-event-playlist";
import type { PlaylistSummary } from "@/lib/spotify/playlists";

type PlaylistIssue = { code: string; message: string };
type PlaylistState = Omit<Awaited<ReturnType<HostEventPlaylist["read"]>>, "eventName" | "warning"> & {
  warning: PlaylistIssue | null;
};

const loadFailure = { code: "events_unavailable", message: "Couldn’t load Spotify playlists. Try again." };
const saveFailure = { code: "events_unavailable", message: "Couldn’t save the playlist. Try again." };

export default function SpotifyPlaylistPicker({ eventId, initial }: { eventId: string; initial: PlaylistState }) {
  const [savedPlaylist, setSavedPlaylist] = useState(initial.savedPlaylist);
  const [choices, setChoices] = useState(initial.choices);
  const [warning, setWarning] = useState(initial.warning);
  const [error, setError] = useState<PlaylistIssue | null>(null);
  const [selectedId, setSelectedId] = useState("");
  const [pending, setPending] = useState<"load" | "save" | null>(null);
  const [status, setStatus] = useState("");

  const endpoint = `/api/host/events/${eventId}/spotify-playlist`;
  const nextOffset = choices?.nextOffset ?? null;
  const issue = error ?? warning;
  const needsSpotify = issue?.code === "spotify_reconnect_required";
  const needsSignIn = issue?.code === "sign_in_required";
  const canSave = !pending && !needsSpotify && !needsSignIn && Boolean(selectedId) && selectedId !== savedPlaylist?.id;

  async function loadChoices(offset: number) {
    if (pending) return;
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
        setError(await response.json());
        return;
      }
      const result: { savedPlaylist: PlaylistSummary } = await response.json();
      setSavedPlaylist(result.savedPlaylist);
      setSelectedId("");
      setWarning(null);
      setStatus("Playlist saved.");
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

      {issue && <p className="error" role="alert">{issue.message}</p>}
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
          <button className="button" type="submit" aria-disabled={!canSave}>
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
    </section>
  );
}

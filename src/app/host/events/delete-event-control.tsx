"use client";

import { useRouter } from "next/navigation";
import { createContext, useContext, useId, useRef, useState, type ReactNode } from "react";

const failure = "Couldn’t delete the event. Try again.";
const ClosureFeedback = createContext<(warning: string) => void>(() => {});

// Feedback lives above the event row so it survives removal of that row on refresh.
export function HostEventList({ children }: { children: ReactNode }) {
  const router = useRouter();
  const heading = useRef<HTMLHeadingElement>(null);
  const [warning, setWarning] = useState("");

  function onClosed(message: string) {
    setWarning(message);
    heading.current?.focus();
    router.refresh();
  }

  return (
    <section aria-labelledby="host-event-list-title">
      <h2 ref={heading} id="host-event-list-title" tabIndex={-1}>Your events</h2>
      {warning && <p className="error" role="alert">{warning}</p>}
      <ClosureFeedback.Provider value={onClosed}>{children}</ClosureFeedback.Provider>
    </section>
  );
}

type Props = { eventId: string; name: string; playlist: { id: string; name: string } | null };

export default function DeleteEventControl({ eventId, name, playlist }: Props) {
  const onClosed = useContext(ClosureFeedback);
  const dialog = useRef<HTMLDialogElement>(null);
  const cancel = useRef<HTMLButtonElement>(null);
  const title = useId();
  const description = useId();
  const [removePlaylist, setRemovePlaylist] = useState(false);
  const [pending, setPending] = useState(false);
  const [error, setError] = useState("");

  function showConfirmation(trigger: HTMLButtonElement) {
    if (pending) return;
    setRemovePlaylist(false);
    setError("");
    // Pointer activation does not focus buttons in every browser. Give the dialog a return target.
    trigger.focus();
    dialog.current?.showModal();
    cancel.current?.focus();
  }

  async function deleteEvent() {
    if (pending) return;
    setPending(true);
    setError("");
    try {
      const response = await fetch(`/api/host/events/${encodeURIComponent(eventId)}`, {
        method: "DELETE",
        headers: { "content-type": "application/json" },
        body: JSON.stringify(removePlaylist && playlist
          ? { deletePlaylist: true, playlistId: playlist.id }
          : { deletePlaylist: false }),
      });
      const result = response.status === 204 ? null : await response.json().catch(() => null);
      if (response.status === 204 || result?.code === "playlist_removal_failed") {
        dialog.current?.close();
        onClosed(result?.message ?? "");
        return;
      }
      setError(result?.message ?? failure);
    } catch {
      setError(failure);
    }
    setPending(false);
  }

  return (
    <div className="stack">
      <button className="button button-secondary" type="button" aria-disabled={pending}
        aria-haspopup="dialog" aria-label={`Delete event: ${name}`} onClick={(event) => showConfirmation(event.currentTarget)}>
        Delete event
      </button>
      <dialog ref={dialog} className="delete-event-dialog invite-panel" aria-labelledby={title}
        aria-describedby={description} onCancel={(event) => { if (pending) event.preventDefault(); }}>
        <div className="stack">
          <h2 id={title}>Delete {name}?</h2>
          <p id={description}>This event will close permanently in Taal. Confirmed and waitlisted guests with an email address will be emailed.</p>
          {playlist && (
            <label className="invite-choice">
              <input type="checkbox" checked={removePlaylist} disabled={pending}
                onChange={(event) => setRemovePlaylist(event.target.checked)} />
              Also remove “{playlist.name}” from my Spotify library
            </label>
          )}
          <div className="invite-actions">
            <button ref={cancel} type="button" className="button button-secondary" disabled={pending}
              onClick={() => dialog.current?.close()}>Cancel</button>
            <button type="button" className="button" aria-disabled={pending}
              onClick={() => void deleteEvent()}>Delete event</button>
          </div>
          {pending && <p role="status">Deleting event…</p>}
          {error && <p className="error" role="alert">{error}</p>}
        </div>
      </dialog>
    </div>
  );
}

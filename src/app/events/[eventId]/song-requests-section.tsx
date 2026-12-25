"use client";

import { useCallback, useLayoutEffect, useRef, useState } from "react";
import TrackSearchSection from "./track-search-section";

const closedMessage = "Song requests are closed.";

type TrackSearchProps = { eventId: string; closesAt: string | null };

function OpenSongRequests({ onRemove, ...props }: TrackSearchProps & { onRemove: () => void }) {
  // This cleanup runs before React removes the form, while the browser still knows what had focus.
  useLayoutEffect(() => onRemove, [onRemove]);
  return <TrackSearchSection {...props} />;
}

/**
 * Shows the song request form, or that requests are closed. The status region stays on the page through
 * the refresh that removes the form, so a close is announced. A page that loads already closed shows plain
 * text and announces nothing.
 */
export default function SongRequestsSection({ open, ...props }: TrackSearchProps & { open: boolean }) {
  const container = useRef<HTMLElement>(null);
  const message = useRef<HTMLParagraphElement>(null);
  const formHadFocus = useRef(false);
  const noteFocus = useCallback(() => {
    formHadFocus.current = container.current?.contains(document.activeElement) ?? false;
  }, []);
  const [wasOpen, setWasOpen] = useState(open);
  const [closedWhileOpen, setClosedWhileOpen] = useState(false);

  if (open !== wasOpen) {
    setWasOpen(open);
    setClosedWhileOpen(!open);
  }

  useLayoutEffect(() => {
    if (closedWhileOpen && formHadFocus.current) message.current?.focus();
    formHadFocus.current = false;
  }, [closedWhileOpen]);

  return (
    <section ref={container} aria-labelledby={open ? undefined : "event-song-requests-closed"}>
      {open ? <OpenSongRequests {...props} onRemove={noteFocus} /> : <h2 id="event-song-requests-closed">Request a song</h2>}
      <p ref={message} className="invite-meta" role="status" tabIndex={-1}>{closedWhileOpen ? closedMessage : ""}</p>
      {!open && !closedWhileOpen && <p className="invite-meta">{closedMessage}</p>}
      {closedWhileOpen && <p><a href="#event-details">Back to event details</a></p>}
    </section>
  );
}

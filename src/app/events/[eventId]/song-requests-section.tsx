"use client";

import { useCallback, useLayoutEffect, useMemo, useRef, useState, type ComponentProps } from "react";
import { SongRequestConfirmation, SongRequestResults, type LateRequestResult } from "./song-request-form";
import TrackSearchSection from "./track-search-section";

const closedMessage = "Song requests are closed.";

type SentRequest = ComponentProps<typeof SongRequestConfirmation>["sent"];
type TrackSearchProps = { eventId: string; closesAt: string | null };

function OpenSongRequests({ onRemove, ...props }: TrackSearchProps & { onRemove: () => void }) {
  // This cleanup runs before React removes the form, while the browser still knows what had focus.
  useLayoutEffect(() => onRemove, [onRemove]);
  return <TrackSearchSection {...props} />;
}

/**
 * Shows the song request form, or that requests are closed. The status region stays on the page through
 * the refresh that removes the form, so a close is announced. A page that loads already closed shows plain
 * text and announces nothing. A confirmation on screen at the close stays, and a request still being sent
 * shows and announces its result here when the server answers.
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
  const [confirmation, setConfirmation] = useState<SentRequest | null>(null);
  const [keptConfirmation, setKeptConfirmation] = useState<SentRequest | null>(null);
  const [lateResult, setLateResult] = useState<LateRequestResult | null>(null);
  const results = useMemo(() => ({ onConfirmationChange: setConfirmation, onLateResult: setLateResult }), []);

  if (open !== wasOpen) {
    setWasOpen(open);
    setClosedWhileOpen(!open);
    setKeptConfirmation(open ? null : confirmation);
    setLateResult(null);
  }

  useLayoutEffect(() => {
    if (closedWhileOpen && formHadFocus.current) message.current?.focus();
    formHadFocus.current = false;
  }, [closedWhileOpen]);

  return (
    <section ref={container} aria-labelledby={open ? undefined : "event-song-requests-closed"}>
      {open ? (
        <SongRequestResults value={results}>
          <OpenSongRequests {...props} onRemove={noteFocus} />
        </SongRequestResults>
      ) : <h2 id="event-song-requests-closed">Request a song</h2>}
      <p ref={message} className="invite-meta" role="status" tabIndex={-1}>{closedWhileOpen ? closedMessage : ""}</p>
      {!open && !closedWhileOpen && <p className="invite-meta">{closedMessage}</p>}
      {/* The guest already heard this confirmation, so it stays outside a live region. */}
      {closedWhileOpen && keptConfirmation && <SongRequestConfirmation sent={keptConfirmation} />}
      <div role="status">
        {closedWhileOpen && lateResult && (lateResult.status === "sent"
          ? <SongRequestConfirmation sent={lateResult} />
          : <p>{lateResult.message}</p>)}
      </div>
      {closedWhileOpen && <p><a href="#event-details">Back to event details</a></p>}
    </section>
  );
}

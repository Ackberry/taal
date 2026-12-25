"use client";

import Link from "next/link";
import { createContext, useContext, useEffect, useLayoutEffect, useRef, useState, type ReactNode } from "react";

const ConfirmCanceledRsvp = createContext<() => void>(() => {});

export function useConfirmCanceledRsvp() {
  return useContext(ConfirmCanceledRsvp);
}

function CanceledRsvpMessage() {
  const heading = useRef<HTMLHeadingElement>(null);
  const title = useRef<HTMLTitleElement>(null);

  useEffect(() => {
    // The cancel button is gone, so move focus to the result.
    heading.current?.focus();
  }, []);

  useLayoutEffect(() => {
    // The tab shows the first title in the head, and the refresh inserts the page's own title ahead of this one.
    const keepFirst = () => {
      if (title.current && document.head.querySelector("title") !== title.current) document.head.prepend(title.current);
    };
    keepFirst();
    const observer = new MutationObserver(keepFirst);
    observer.observe(document.head, { childList: true });
    return () => observer.disconnect();
  }, []);

  return (
    <main className="page">
      <title ref={title}>RSVP canceled | Taal</title>
      <h1 ref={heading} tabIndex={-1} aria-describedby="canceled-rsvp-result">RSVP canceled</h1>
      <p id="canceled-rsvp-result">Your RSVP is canceled. You need a live invite to rejoin.</p>
      <p><Link href="/">Discover events</Link></p>
    </main>
  );
}

/**
 * Shows the confirmation in place of the event page after this tab cancels an RSVP. It sits in the layout
 * so that it stays while the page beneath refreshes to what a guest without access can see. The state is
 * only in memory: reloading or returning to the URL shows that page, and no URL can bring up the message.
 */
export function CanceledRsvpBoundary({ children }: { children: ReactNode }) {
  const [canceled, setCanceled] = useState(false);

  return (
    <ConfirmCanceledRsvp value={() => setCanceled(true)}>
      {canceled ? <CanceledRsvpMessage /> : children}
    </ConfirmCanceledRsvp>
  );
}

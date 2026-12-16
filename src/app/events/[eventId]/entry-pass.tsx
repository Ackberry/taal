"use client";

import Image from "next/image";
import { useState } from "react";

export default function EntryPass({ eventId }: { eventId: string }) {
  const [pass, setPass] = useState<{ qrImage: string; token: string } | null>(null);
  const [pending, setPending] = useState(false);
  const [message, setMessage] = useState("");

  async function showPass() {
    setPending(true);
    setMessage("");
    try {
      const response = await fetch(`/api/events/${eventId}/check-in`, {
        method: "POST",
        headers: { "content-type": "application/json" },
        body: JSON.stringify({ action: "pass" }),
      });
      if (!response.ok) throw new Error();
      setPass(await response.json());
    } catch {
      setMessage("Couldn’t load your entry pass. Reload this event to check your RSVP.");
    } finally {
      setPending(false);
    }
  }

  return (
    <section aria-labelledby="entry-pass">
      <h2 id="entry-pass">Entry pass</h2>
      {pass ? (
        <>
          <Image src={pass.qrImage} unoptimized width={240} height={240} alt="Entry pass QR code" />
          <p><label htmlFor="entry-pass-code">Manual check-in code</label></p>
          <input id="entry-pass-code" value={pass.token} readOnly />
        </>
      ) : <button type="button" className="button button-secondary" onClick={showPass} disabled={pending}>
        {pending ? "Loading pass…" : "Show entry pass"}
      </button>}
      <p role="status">{message}</p>
    </section>
  );
}

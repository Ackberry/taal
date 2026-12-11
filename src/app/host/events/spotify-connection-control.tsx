"use client";

import { useState } from "react";

export default function SpotifyConnectionControl({ connected, recoveryMessage }: {
  connected: boolean;
  recoveryMessage?: string;
}) {
  const [pending, setPending] = useState(false);
  const [error, setError] = useState(recoveryMessage);

  async function connect() {
    if (pending) return;
    setPending(true);
    setError(undefined);

    try {
      const response = await fetch("/api/host/spotify", { method: "POST" });
      const result = await response.json();
      if (response.ok && typeof result.authorizationUrl === "string") {
        window.location.assign(result.authorizationUrl);
        return;
      }
      setError(result.message ?? "Couldn’t start Spotify authorization. Try again.");
    } catch {
      setError("Couldn’t start Spotify authorization. Try again.");
    }
    setPending(false);
  }

  return (
    <div className="stack">
      <p className="invite-meta" role="status">{connected ? "Spotify connected" : "Spotify not connected"}</p>
      <button className="button button-secondary" type="button" aria-disabled={pending} onClick={connect}>
        {pending ? "Opening Spotify…" : connected ? "Reconnect Spotify" : "Connect Spotify"}
      </button>
      {error && <p className="error" role="alert">{error}</p>}
    </div>
  );
}

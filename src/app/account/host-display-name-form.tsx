"use client";

import { useState, type FormEvent } from "react";
import { hostDisplayNameMaxLength } from "@/lib/events/host-profile-input";

export default function HostDisplayNameForm({ initialDisplayName }: { initialDisplayName: string | null }) {
  const [displayName, setDisplayName] = useState(initialDisplayName ?? "");
  const [pending, setPending] = useState(false);
  const [error, setError] = useState("");
  const [status, setStatus] = useState("");

  async function saveDisplayName(event: FormEvent<HTMLFormElement>) {
    event.preventDefault();
    if (pending) return;

    setPending(true);
    setError("");
    setStatus("");
    try {
      const response = await fetch("/api/host/profile", {
        method: "PATCH",
        headers: { "content-type": "application/json" },
        body: JSON.stringify({ displayName }),
      });
      const result = await response.json();
      if (!response.ok) {
        setError(result.message ?? "Couldn’t save your display name.");
        return;
      }
      setDisplayName(result.displayName);
      setStatus("Display name saved.");
    } catch {
      setError("Couldn’t save your display name. Try again.");
    } finally {
      setPending(false);
    }
  }

  return (
    <form className="stack" onSubmit={saveDisplayName}>
      <label htmlFor="host-display-name">Host display name</label>
      <input id="host-display-name" name="displayName" value={displayName} required
        maxLength={hostDisplayNameMaxLength} readOnly={pending}
        onChange={(event) => {
          setDisplayName(event.target.value);
          setError("");
          setStatus("");
        }}
      />
      <button className="button" type="submit" aria-disabled={pending}>
        {pending ? "Saving…" : "Save display name"}
      </button>
      {error && <p className="error" role="alert">{error}</p>}
      <p role="status">{status}</p>
    </form>
  );
}

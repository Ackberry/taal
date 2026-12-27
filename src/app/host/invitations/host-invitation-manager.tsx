"use client";

import { useState, type FormEvent } from "react";
import type { HostInvitationView } from "@/lib/events/host-invitation-input";

export default function HostInvitationManager({ initialInvitations, issuanceEnabled }: {
  initialInvitations: HostInvitationView[];
  issuanceEnabled: boolean;
}) {
  const [invitations, setInvitations] = useState(initialInvitations);
  const [email, setEmail] = useState("");
  /** The ID of the invitation being revoked, or "send" while one is being sent. */
  const [pending, setPending] = useState<string | null>(null);
  const [message, setMessage] = useState("");
  const [error, setError] = useState("");

  async function update(operation: "POST" | "PATCH", body: { email: string } | { id: string }) {
    // The buttons use aria-disabled so that keyboard focus stays on them.
    if (pending) return;
    setPending("id" in body ? body.id : "send");
    setMessage("");
    setError("");
    try {
      const response = await fetch("/api/host/invitations", {
        method: operation, headers: { "content-type": "application/json" }, body: JSON.stringify(body),
      });
      if (!response.ok) {
        setError((await response.json()).message);
        return;
      }
      if ("id" in body) {
        setInvitations((previous) => previous.map((row) => row.id === body.id ? { ...row, status: "revoked" } : row));
        setMessage("Invitation revoked.");
      } else {
        const invitation: HostInvitationView = await response.json();
        setInvitations((previous) => [invitation, ...previous.filter(({ id }) => id !== invitation.id)]);
        setEmail("");
        setMessage(response.status === 201 ? "Invitation email queued." : "This recipient already has a live invitation.");
      }
    } catch {
      setError("Couldn’t manage the invitation. Try again.");
    } finally {
      setPending(null);
    }
  }

  function issue(event: FormEvent<HTMLFormElement>) {
    event.preventDefault();
    void update("POST", { email });
  }

  return (
    <>
      {issuanceEnabled ? (
        <form className="stack invite-panel host-invitation-form" onSubmit={issue}>
          <label htmlFor="host-invite-email">Recipient email</label>
          <input id="host-invite-email" type="email" autoComplete="email" maxLength={254}
            value={email} onChange={(event) => setEmail(event.target.value)} readOnly={pending === "send"} required />
          <p>The invitation expires in seven days.</p>
          <button type="submit" className="button" aria-disabled={pending !== null}>
            {pending === "send" ? "Sending…" : "Send host invitation"}
          </button>
        </form>
      ) : <p>Sending host invitations is not enabled.</p>}
      <p role="status">{message}</p>
      {error && <p className="error" role="alert">{error}</p>}
      {invitations.length > 0 && (
        <section aria-labelledby="recent-invitations">
          <h2 id="recent-invitations">Recent invitations</h2>
          <ul className="invite-list stack host-invitation-list">
            {invitations.map(({ id, email, status, expiresAt }) => (
              <li className="invite-panel stack" key={id}>
                <h3>{email}</h3>
                <p>{status === "pending" ? <>Pending · expires <time dateTime={expiresAt}>{expiresAt.slice(0, 10)} UTC</time></>
                  : status === "revoked" ? "Revoked" : "Accepted"}</p>
                {status === "pending" && <button type="button" className="button button-secondary"
                  aria-disabled={pending !== null} onClick={() => void update("PATCH", { id })}>
                  {pending === id ? "Revoking…" : "Revoke invitation"}
                </button>}
              </li>
            ))}
          </ul>
        </section>
      )}
    </>
  );
}

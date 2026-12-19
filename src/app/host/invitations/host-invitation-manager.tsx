"use client";

import { useState, type FormEvent } from "react";
import type { HostInvitationView } from "@/lib/events/host-invitation-input";

export default function HostInvitationManager({ initialInvitations, issuanceEnabled }: {
  initialInvitations: HostInvitationView[];
  issuanceEnabled: boolean;
}) {
  const [invitations, setInvitations] = useState(initialInvitations);
  const [email, setEmail] = useState("");
  const [pending, setPending] = useState(false);
  const [message, setMessage] = useState("");

  async function update(operation: "POST" | "PATCH", body: { email: string } | { id: string }) {
    setPending(true);
    setMessage("");
    try {
      const response = await fetch("/api/host/invitations", {
        method: operation, headers: { "content-type": "application/json" }, body: JSON.stringify(body),
      });
      if (!response.ok) {
        const error = await response.json();
        setMessage(error.message);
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
      setMessage("Couldn’t manage the invitation. Try again.");
    } finally {
      setPending(false);
    }
  }

  function issue(event: FormEvent<HTMLFormElement>) {
    event.preventDefault();
    void update("POST", { email });
  }

  return (
    <>
      {issuanceEnabled ? (
        <form className="stack invite-panel" onSubmit={issue}>
          <label htmlFor="host-invite-email">Recipient email</label>
          <input id="host-invite-email" type="email" autoComplete="email" maxLength={254}
            value={email} onChange={(event) => setEmail(event.target.value)} required />
          <p>The invitation expires in seven days.</p>
          <button type="submit" className="button" disabled={pending}>Send host invitation</button>
        </form>
      ) : <p>Sending host invitations is not enabled.</p>}
      <p role="status">{message}</p>
      {invitations.length > 0 && (
        <section aria-labelledby="recent-invitations">
          <h2 id="recent-invitations">Recent invitations</h2>
          <ul className="invite-list stack">
            {invitations.map(({ id, email, status, expiresAt }) => (
              <li className="invite-panel stack" key={id}>
                <h3>{email}</h3>
                <p>{status === "pending" ? <>Pending · expires <time dateTime={expiresAt}>{expiresAt.slice(0, 10)} UTC</time></>
                  : status === "revoked" ? "Revoked" : "Accepted"}</p>
                {status === "pending" && <button type="button" className="button button-secondary"
                  disabled={pending} onClick={() => void update("PATCH", { id })}>Revoke invitation</button>}
              </li>
            ))}
          </ul>
        </section>
      )}
    </>
  );
}

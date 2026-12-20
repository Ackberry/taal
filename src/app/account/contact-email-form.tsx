"use client";

import { useState, type FormEvent } from "react";

export default function ContactEmailForm({ initialContactEmail }: { initialContactEmail: string | null }) {
  const [contactEmail, setContactEmail] = useState(initialContactEmail ?? "");
  const [pending, setPending] = useState(false);
  const [error, setError] = useState("");
  const [status, setStatus] = useState("");

  async function saveContactEmail(event: FormEvent<HTMLFormElement>) {
    event.preventDefault();
    if (pending) return;

    setPending(true);
    setError("");
    setStatus("");
    try {
      const response = await fetch("/api/account/contact-email", {
        method: "PATCH",
        headers: { "content-type": "application/json" },
        body: JSON.stringify({ contactEmail }),
      });
      const result = await response.json();
      if (!response.ok) {
        setError(result.message ?? "Couldn’t save your contact email.");
        return;
      }

      setContactEmail(result.contactEmail);
      setStatus("Contact email saved.");
    } catch {
      setError("Couldn’t save your contact email. Try again.");
    } finally {
      setPending(false);
    }
  }

  return (
    <section aria-labelledby="contact-email-title">
      <h2 id="contact-email-title">Contact email</h2>
      <form className="stack" onSubmit={saveContactEmail}>
        <label htmlFor="contact-email">Email address for event updates</label>
        <input id="contact-email" name="contactEmail" type="email" autoComplete="email"
          value={contactEmail} required readOnly={pending}
          onChange={(event) => {
            setContactEmail(event.target.value);
            setError("");
            setStatus("");
          }}
        />
        <button className="button" type="submit" aria-disabled={pending}>
          {pending ? "Saving…" : "Save contact email"}
        </button>
        {error && <p className="error" role="alert">{error}</p>}
        <p role="status">{status}</p>
      </form>
    </section>
  );
}

"use client";

import { useState, type FormEvent } from "react";
import {
  featuredArtistLimit, featuredArtistNameLimit, parseEventListingUpdate, type EventListingUpdate,
} from "@/lib/events/event-listing-input";

const artistSlots = Array.from({ length: featuredArtistLimit }, (_, index) => index);

export default function EventListingControl({ eventId, name, initialListed, initialFeaturedArtists }: {
  eventId: string;
  name: string;
  initialListed: boolean;
  initialFeaturedArtists: string[];
}) {
  const [listed, setListed] = useState(initialListed);
  const [artists, setArtists] = useState(() => artistSlots.map((index) => initialFeaturedArtists[index] ?? ""));
  const [saving, setSaving] = useState<"listing" | "artists" | null>(null);
  const [error, setError] = useState("");
  const [notice, setNotice] = useState("");
  const pending = saving !== null;
  const action = saving === "listing" ? (listed ? "Hiding…" : "Listing…") : listed ? "Hide event" : "List event";
  const progress = saving === "artists" ? "Saving featured artists…" : listed ? "Hiding event…" : "Listing event…";

  async function saveListing(update: EventListingUpdate) {
    if (pending) return;
    setSaving("listed" in update ? "listing" : "artists");
    setError("");
    setNotice("");

    try {
      const response = await fetch(`/api/host/events/${eventId}/listing`, {
        method: "PATCH",
        headers: { "content-type": "application/json" },
        body: JSON.stringify(update),
      });
      const result = await response.json();
      if (!response.ok) {
        setError(result.message ?? "Couldn’t save the event listing.");
        return;
      }
      const saved = parseEventListingUpdate(result);
      if (!saved) throw new Error("Invalid listing response");
      if ("listed" in saved) {
        setListed(saved.listed);
      } else {
        setArtists(artistSlots.map((index) => saved.featuredArtists[index] ?? ""));
        setNotice(saved.featuredArtists.length ? "Featured artists saved." : "Featured artists cleared.");
      }
    } catch {
      setError("Couldn’t save the event listing. Try again.");
    } finally {
      setSaving(null);
    }
  }

  function saveFeaturedArtists(event: FormEvent<HTMLFormElement>) {
    event.preventDefault();
    void saveListing({ featuredArtists: artists });
  }

  return (
    <div className="stack">
      <p className="invite-meta" role="status">
        {listed ? "Listed for discovery" : "Hidden from discovery"}
      </p>
      <button className="button button-secondary" type="button" aria-disabled={pending}
        aria-label={`${action}: ${name}`} onClick={() => void saveListing({ listed: !listed })}>
        {action}
      </button>
      <details>
        <summary aria-label={`Featured artists for ${name}`}>Featured artists</summary>
        <form className="stack" method="post" onSubmit={saveFeaturedArtists} aria-busy={pending}>
          <p className="invite-meta">Enter up to {featuredArtistLimit} artist names to show on the listing. Leave every field blank to clear it.</p>
          {artistSlots.map((index) => (
            <label key={index}>
              Artist {index + 1}
              <input type="text" maxLength={featuredArtistNameLimit} value={artists[index]} readOnly={pending}
                onChange={(event) => {
                  const value = event.target.value;
                  setArtists((current) => current.map((artist, slot) => slot === index ? value : artist));
                }} />
            </label>
          ))}
          <button className="button button-secondary" type="submit" aria-disabled={pending}>
            {saving === "artists" ? "Saving…" : "Save featured artists"}
          </button>
        </form>
      </details>
      <p className="invite-meta" role="status" hidden={!pending && !notice}>{pending ? progress : notice}</p>
      {error && <p className="error" role="alert">{error}</p>}
    </div>
  );
}

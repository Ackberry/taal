"use client";

import { useRouter } from "next/navigation";
import { useRef, useState, useTransition, type FormEvent } from "react";
import EventMediaImage from "@/app/event-media-image";
import { eventImageAltMaxLength, eventImageLimit, type EventImageKind, type EventImageSummary } from "@/lib/events/event-media-record";

type MediaAction = EventImageKind | "remove";
type Feedback = { action: MediaAction; message: string; error?: boolean };

export default function EventMediaManager({ eventId, photo, references }: {
  eventId: string;
  photo?: EventImageSummary;
  references: EventImageSummary[];
}) {
  const router = useRouter();
  const referenceHeading = useRef<HTMLHeadingElement>(null);
  const [refreshing, startRefresh] = useTransition();
  /** The upload kind in progress, or the ID of the image being removed. */
  const [active, setActive] = useState<string | null>(null);
  const [feedback, setFeedback] = useState<Feedback | null>(null);
  const pending = active !== null || refreshing;
  const imageCount = references.length + (photo ? 1 : 0);
  const atLimit = imageCount >= eventImageLimit;
  const endpoint = `/api/host/events/${eventId}/media`;

  function refresh() {
    startRefresh(() => {
      router.refresh();
      // In the transition, so the pending label stays until the refreshed images arrive.
      setActive(null);
    });
  }

  async function changeMedia(nextAction: MediaAction, url: string, options: RequestInit, success: string, target: { form?: HTMLFormElement; imageId?: string }) {
    if (pending) return;
    setActive(target.imageId ?? nextAction);
    setFeedback(nextAction === "remove" ? { action: nextAction, message: "Removing image…" } : null);
    try {
      const response = await fetch(url, options);
      if (!response.ok) {
        const result = await response.json().catch(() => null);
        setFeedback({ action: nextAction, message: result?.message ?? "Couldn’t update event images.", error: true });
        if (response.status === 404 || response.status === 409) refresh();
        else setActive(null);
        return;
      }

      target.form?.reset();
      if (nextAction === "remove") referenceHeading.current?.focus();
      setFeedback({ action: nextAction, message: success });
      refresh();
    } catch {
      setFeedback({ action: nextAction, message: "Couldn’t update event images. Try again.", error: true });
      setActive(null);
    }
  }

  function upload(event: FormEvent<HTMLFormElement>, kind: EventImageKind) {
    event.preventDefault();
    const form = event.currentTarget;
    const body = new FormData(form);
    body.set("kind", kind);
    const success = kind === "photo" ? "Event photo saved." : "Reference image added.";
    void changeMedia(kind, endpoint, { method: "POST", body }, success, { form });
  }

  return (
    <>
      <p className="invite-meta">
        {imageCount} of {eventImageLimit} images. {atLimit
          ? "Remove a reference image before adding another."
          : "The event photo counts toward the limit."}
      </p>
      <section className="stack" aria-labelledby="event-photo-heading">
        <h2 id="event-photo-heading">Event photo</h2>
        {photo && <EventMediaImage eventId={eventId} image={photo} eager />}
        <ImageUploadForm kind="photo" label={photo ? "Replace event photo" : "Add event photo"}
          disabled={pending || (atLimit && !photo)} uploading={active === "photo"} onSubmit={upload} />
        <MediaFeedback feedback={feedback?.action === "photo" ? feedback : null} />
      </section>

      <section className="stack" aria-labelledby="reference-images-heading">
        <h2 id="reference-images-heading" ref={referenceHeading} tabIndex={-1}>Private reference images</h2>
        <p className="invite-meta">Confirmed guests can see these images on the event page.</p>
        {references.length > 0 && (
          <ul className="event-image-list invite-list">
            {references.map((image, index) => (
              <li className="stack invite-panel" key={image.id}>
                <EventMediaImage eventId={eventId} image={image} />
                <p className="invite-meta">{image.alt || `Reference image ${index + 1}`}</p>
                {/* aria-disabled keeps keyboard focus on the button while a removal runs; changeMedia ignores clicks. */}
                <button className="button button-secondary" type="button" aria-disabled={pending || undefined}
                  aria-label={`${active === image.id ? "Removing" : "Remove"} image ${index + 1}${image.alt ? ` (${image.alt})` : ""}`}
                  onClick={() => void changeMedia("remove", `${endpoint}?imageId=${image.id}`, { method: "DELETE" }, "Reference image removed.", { imageId: image.id })}>
                  {active === image.id ? "Removing…" : "Remove image"}
                </button>
              </li>
            ))}
          </ul>
        )}
        <MediaFeedback feedback={feedback?.action === "remove" ? feedback : null} />
        <ImageUploadForm kind="reference" label="Add reference image" disabled={pending || atLimit}
          uploading={active === "reference"} onSubmit={upload} />
        <MediaFeedback feedback={feedback?.action === "reference" ? feedback : null} />
      </section>
    </>
  );
}

function ImageUploadForm({ kind, label, disabled, uploading, onSubmit }: {
  kind: EventImageKind;
  label: string;
  disabled: boolean;
  uploading: boolean;
  onSubmit: (event: FormEvent<HTMLFormElement>, kind: EventImageKind) => void;
}) {
  return (
    <form className="stack invite-panel event-image-upload" method="post" encType="multipart/form-data"
      onSubmit={(event) => onSubmit(event, kind)}>
      <fieldset className="stack invite-expiration" disabled={disabled}>
        <label htmlFor={`${kind}-file`}>{kind === "photo" ? "Event photo file" : "Reference image file"}</label>
        <input id={`${kind}-file`} name="image" type="file" required
          accept="image/jpeg,image/png,image/webp" aria-describedby={`${kind}-limits`} />
        <p id={`${kind}-limits`} className="invite-meta">JPEG, PNG, or still WebP up to 3 MB.</p>
        <label htmlFor={`${kind}-alt`}>Image description (optional)</label>
        <input id={`${kind}-alt`} name="alt" type="text" maxLength={eventImageAltMaxLength} />
      </fieldset>
      <button className="button" type="submit" disabled={disabled}>{uploading ? "Uploading…" : label}</button>
    </form>
  );
}

function MediaFeedback({ feedback }: { feedback: Feedback | null }) {
  return (
    <>
      <div role="status">{!feedback?.error && feedback?.message}</div>
      {feedback?.error && <p className="error" role="alert">{feedback.message}</p>}
    </>
  );
}

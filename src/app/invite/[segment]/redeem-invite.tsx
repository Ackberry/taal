"use client";

import { notFound } from "next/navigation";
import { useEffect, useRef, useState } from "react";
import { isEventId } from "@/lib/events/event-record";

type Redemption =
  | { status: "redeemed"; eventId: string }
  | { status: "unavailable" }
  | { status: "sign_in_required" }
  | { status: "error"; message: string };

const retryMessage = "We couldn’t open the invite. Try again.";

async function redeemInvite(segment: string): Promise<Redemption> {
  try {
    const response = await fetch("/api/invites/redeem", {
      method: "POST",
      headers: { "Content-Type": "application/json" },
      body: JSON.stringify({ invite: segment }),
    });
    if (response.status === 404) return { status: "unavailable" };
    if (response.status === 401) return { status: "sign_in_required" };

    const body = await response.json();
    if (response.ok && typeof body?.eventId === "string" && isEventId(body.eventId)) {
      return { status: "redeemed", eventId: body.eventId };
    }

    return { status: "error", message: typeof body?.message === "string" ? body.message : retryMessage };
  } catch {
    return { status: "error", message: retryMessage };
  }
}

export default function RedeemInvite({ segment }: { segment: string }) {
  const request = useRef<Promise<Redemption> | null>(null);
  const [attempt, setAttempt] = useState(0);
  const [result, setResult] = useState<Redemption | null>(null);
  const [retrying, setRetrying] = useState(false);
  const outcomeAlert = useRef<HTMLParagraphElement>(null);

  useEffect(() => {
    // Reuse the request if React restarts this effect during hydration.
    request.current ??= redeemInvite(segment);
    let current = true;
    void request.current.then((outcome) => {
      if (!current) return;
      if (outcome.status === "redeemed") {
        window.location.replace(`/events/${outcome.eventId}`);
      } else {
        setResult(outcome);
        setRetrying(false);
      }
    });
    return () => { current = false; };
  }, [attempt, segment]);

  // A retry that ends without the Try again button, such as an ended session, moves focus to its message so it
  // doesn't fall to the page body. A retry that fails again keeps focus on the button.
  useEffect(() => {
    if (attempt > 0 && !retrying && result?.status === "sign_in_required" &&
      document.activeElement === document.body) outcomeAlert.current?.focus();
  }, [attempt, retrying, result]);

  if (result?.status === "unavailable") notFound();

  if (result?.status === "sign_in_required") {
    return (
      <div className="stack invite-redemption">
        <p role="alert" ref={outcomeAlert} tabIndex={-1}>Your session ended. Sign in again to open the invite.</p>
        <button className="button" type="button" onClick={() => window.location.reload()}>Sign in again</button>
      </div>
    );
  }

  if (result?.status === "error") {
    return (
      <div className="stack invite-redemption">
        {/* A new key on each attempt announces the message again, even when it repeats. */}
        {!retrying && <p key={attempt} className="error" role="alert">{result.message}</p>}
        <p className="invite-redemption-status" role="status">{retrying ? "Opening invite…" : ""}</p>
        {/* The button stays while the retry runs, so keyboard focus stays on it. */}
        <button className="button" type="button" aria-disabled={retrying} onClick={() => {
          if (retrying) return;
          request.current = null;
          setRetrying(true);
          setAttempt((previous) => previous + 1);
        }}>{retrying ? "Trying again…" : "Try again"}</button>
      </div>
    );
  }

  return <p role="status">Opening invite…</p>;
}

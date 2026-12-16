"use client";

import type { IScannerControls } from "@zxing/browser";
import { useEffect, useRef, useState, type FormEvent } from "react";

const resultMessages = {
  admitted: "Guest checked in.",
  already_checked_in: "Already checked in.",
  invalid_pass: "This pass is invalid for this event.",
};

export default function ScanPass({ eventId }: { eventId: string }) {
  const video = useRef<HTMLVideoElement>(null);
  const controls = useRef<IScannerControls | null>(null);
  const cameraRun = useRef(0);
  const [camera, setCamera] = useState(false);
  const [pending, setPending] = useState(false);
  const [token, setToken] = useState("");
  const [message, setMessage] = useState("");

  useEffect(() => () => {
    cameraRun.current++;
    controls.current?.stop();
  }, []);

  function stopCamera() {
    cameraRun.current++;
    controls.current?.stop();
    controls.current = null;
    setCamera(false);
  }

  async function scan(token: string) {
    setPending(true);
    setMessage("");
    try {
      const response = await fetch(`/api/events/${eventId}/check-in`, {
        method: "POST",
        headers: { "content-type": "application/json" },
        body: JSON.stringify({ token }),
      });
      const data = await response.json();
      setMessage(response.ok
        ? resultMessages[data.status as keyof typeof resultMessages]
        : data.message || "Couldn’t check in this guest.");
    } catch {
      setMessage("Couldn’t check in this guest. Try again.");
    } finally {
      setPending(false);
    }
  }

  async function startCamera() {
    const run = ++cameraRun.current;
    const target = video.current;
    if (!target) return;
    setCamera(true);
    setMessage("");
    try {
      const { BrowserQRCodeReader } = await import("@zxing/browser");
      if (run !== cameraRun.current) return;
      const next = await new BrowserQRCodeReader().decodeFromConstraints(
        { video: { facingMode: { ideal: "environment" } }, audio: false },
        target,
        (result, _error, stream) => {
          if (!result || run !== cameraRun.current) return;
          stream.stop();
          stopCamera();
          void scan(result.getText());
        },
      );
      if (run === cameraRun.current) controls.current = next;
      else next.stop();
    } catch {
      if (run !== cameraRun.current) return;
      stopCamera();
      setMessage("Camera access is unavailable. Enter the pass code below.");
    }
  }

  function submit(event: FormEvent<HTMLFormElement>) {
    event.preventDefault();
    stopCamera();
    void scan(token.trim());
  }

  return (
    <section className="stack" aria-labelledby="scan-pass">
      <h2 id="scan-pass">Scan an entry pass</h2>
      <video aria-label="Camera preview" hidden={!camera} ref={video} playsInline muted width={320} style={{ maxWidth: "100%" }} />
      {camera ? (
        <button className="button button-secondary" type="button" onClick={stopCamera}>Stop camera</button>
      ) : (
        <button className="button" type="button" disabled={pending} onClick={startCamera}>Start camera</button>
      )}
      <form className="stack" onSubmit={submit}>
        <label htmlFor="check-in-code">Manual check-in code</label>
        <input id="check-in-code" value={token} onChange={(event) => setToken(event.target.value)}
          autoComplete="off" maxLength={43} minLength={43} required />
        <button className="button button-secondary" type="submit" disabled={pending}>Check pass</button>
      </form>
      <p role="status">{pending ? "Checking the pass…" : message}</p>
    </section>
  );
}

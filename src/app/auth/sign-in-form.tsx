"use client";

import { FirebaseError } from "firebase/app";
import {
  GoogleAuthProvider,
  RecaptchaVerifier,
  signInWithPhoneNumber,
  signInWithPopup,
  type ConfirmationResult,
} from "firebase/auth";
import { useEffect, useId, useRef, useState, type FormEvent } from "react";
import { BrowserSessionError, startBrowserSession } from "@/lib/auth/browser-session";
import { normalizeUsPhoneNumber } from "@/lib/auth/phone";
import { parseReturnPath } from "@/lib/auth/return-path";
import { isPhoneNumberError, isVerificationCodeError } from "@/lib/forms/field-errors";
import { getFirebaseBrowserAuth } from "@/lib/firebase/browser";

const firebaseMessages: Record<string, string> = {
  "auth/invalid-verification-code": "That code doesn’t match. Check it and try again.",
  "auth/code-expired": "That code expired. Request a new one.",
  "auth/popup-blocked": "Allow pop-ups in your browser to continue with Google.",
  "auth/popup-closed-by-user": "The Google sign-in window closed. Try again when you’re ready.",
  "auth/too-many-requests": "There have been too many attempts. Try again later.",
};

const progress = {
  google: "Opening Google…",
  sms: "Sending a code by text…",
  verify: "Checking your code…",
};

function getErrorMessage(error: unknown, fallback: string): string {
  if (error instanceof BrowserSessionError) return error.message;
  if (error instanceof FirebaseError) return firebaseMessages[error.code] ?? fallback;
  return fallback;
}

export default function SignInForm({ returnPath, googleOnly = false }: {
  returnPath: string;
  googleOnly?: boolean;
}) {
  const [phone, setPhone] = useState("");
  const [code, setCode] = useState("");
  const [confirmation, setConfirmation] = useState<ConfirmationResult | null>(null);
  const [pending, setPending] = useState<"google" | "sms" | "verify" | null>(null);
  const [error, setError] = useState("");
  // A new key on each shown error mounts a new alert, so a repeated message is announced again.
  const [errorKey, setErrorKey] = useState(0);
  // The field the error is about, if any. That field links the message and is marked invalid.
  const [errorField, setErrorField] = useState<"phone" | "code" | null>(null);
  const errorId = useId();
  const phoneInput = useRef<HTMLInputElement>(null);
  const codeInput = useRef<HTMLInputElement>(null);
  const captchaContainer = useRef<HTMLDivElement>(null);
  const returnFocusToPhone = useRef(false);
  // Buttons use aria-disabled rather than disabled while busy, so keyboard focus stays on them. Each handler
  // returns early instead. The field a request uses is read-only until the request finishes, for the same reason.
  const busy = pending !== null;

  useEffect(() => {
    if (confirmation) {
      codeInput.current?.focus();
    } else if (returnFocusToPhone.current) {
      phoneInput.current?.focus();
      returnFocusToPhone.current = false;
    }
  }, [confirmation]);

  function showError(message: string, field: "phone" | "code" | null = null) {
    setError(message);
    setErrorField(message ? field : null);
    if (message) setErrorKey((key) => key + 1);
  }

  async function signInWithGoogle() {
    if (busy) return;
    showError("");
    setPending("google");
    try {
      const credential = await signInWithPopup(getFirebaseBrowserAuth(), new GoogleAuthProvider());
      await startBrowserSession(credential);
      window.location.replace(parseReturnPath(returnPath));
    } catch (error) {
      showError(getErrorMessage(error, "We couldn’t sign you in with Google. Try again."));
      setPending(null);
    }
  }

  async function sendCode(event: FormEvent<HTMLFormElement>) {
    event.preventDefault();
    if (busy) return;
    showError("");
    const normalized = normalizeUsPhoneNumber(phone);
    if (!normalized) {
      showError("Enter a valid U.S. phone number.", "phone");
      return;
    }

    let verifier: RecaptchaVerifier | undefined;
    setPending("sms");
    try {
      const auth = getFirebaseBrowserAuth();
      if (!captchaContainer.current) throw new Error("Missing reCAPTCHA container.");

      verifier = new RecaptchaVerifier(auth, captchaContainer.current, { size: "invisible" });
      setConfirmation(await signInWithPhoneNumber(auth, normalized, verifier));
    } catch (error) {
      showError(getErrorMessage(error, "We couldn’t send a text. Check your number and try again."),
        error instanceof FirebaseError && isPhoneNumberError(error.code) ? "phone" : null);
    } finally {
      verifier?.clear();
      setPending(null);
    }
  }

  function resetCode() {
    if (busy) return;
    returnFocusToPhone.current = true;
    setConfirmation(null);
    setCode("");
    showError("");
  }

  async function verifyCode(event: FormEvent<HTMLFormElement>) {
    event.preventDefault();
    if (!confirmation || busy) return;

    showError("");
    setPending("verify");
    try {
      const credential = await confirmation.confirm(code);
      await startBrowserSession(credential);
      window.location.replace(parseReturnPath(returnPath));
    } catch (error) {
      if (error instanceof BrowserSessionError) {
        returnFocusToPhone.current = true;
        setConfirmation(null);
        setCode("");
      }
      showError(getErrorMessage(error, "We couldn’t verify the code. Try again."),
        error instanceof FirebaseError && isVerificationCodeError(error.code) ? "code" : null);
      setPending(null);
    }
  }

  return (
    <div className="sign-in-options">
      <button className="button button-secondary" type="button" aria-disabled={busy} onClick={signInWithGoogle}>
        {pending === "google" ? "Opening Google…" : "Continue with Google"}
      </button>

      {!googleOnly && (
        <>
          <div className="option-divider">or</div>

          {confirmation ? (
            <form className="stack" onSubmit={verifyCode}>
              <p role="status">Code sent. Enter the six-digit code from your text.</p>
              <label htmlFor="verification-code">Verification code</label>
              <input
                id="verification-code"
                ref={codeInput}
                value={code}
                onChange={(event) => setCode(event.target.value)}
                readOnly={pending === "verify"}
                autoComplete="one-time-code"
                inputMode="numeric"
                aria-invalid={errorField === "code" || undefined}
                aria-describedby={errorField === "code" ? errorId : undefined}
                pattern="[0-9]{6}"
                maxLength={6}
                required
              />
              <button className="button" type="submit" aria-disabled={busy}>
                {pending === "verify" ? "Verifying…" : "Verify code"}
              </button>
              <button className="text-button" type="button" aria-disabled={busy} onClick={resetCode}>
                Use a different number or request a new code
              </button>
            </form>
          ) : (
            <form className="stack" onSubmit={sendCode}>
              <label htmlFor="phone-number">U.S. phone number</label>
              <input
                id="phone-number"
                ref={phoneInput}
                type="tel"
                value={phone}
                onChange={(event) => setPhone(event.target.value)}
                readOnly={pending === "sms"}
                autoComplete="tel"
                aria-invalid={errorField === "phone" || undefined}
                aria-describedby={errorField === "phone" ? errorId : undefined}
                maxLength={40}
                required
              />
              <button className="button" type="submit" aria-disabled={busy}>
                {pending === "sms" ? "Sending…" : "Get a code by text"}
              </button>
            </form>
          )}
        </>
      )}
      <p className="sign-in-status invite-meta" role="status">{pending ? progress[pending] : ""}</p>
      {error && <p key={errorKey} id={errorId} className="error" role="alert">{error}</p>}
      {!googleOnly && <div ref={captchaContainer} />}
    </div>
  );
}

import "server-only";

import { describeWriteFailure } from "@/lib/firebase/firestore-transaction";

/**
 * The server log line for an RSVP that couldn't be saved or canceled. It carries only the error code and how many
 * times the transaction ran, never the error message, which can name the event and participant documents.
 */
export function rsvpFailureLog(action: "submit" | "cancel", error: unknown): string {
  const { code, attempts } = describeWriteFailure(error);
  const what = action === "cancel" ? "cancel an RSVP" : "save an RSVP";
  return `Taal could not ${what}. Error code: ${code}. Transaction attempts: ${attempts ?? "none"}.`;
}

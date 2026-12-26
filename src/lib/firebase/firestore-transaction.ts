import "server-only";

import type { Firestore, Transaction } from "firebase-admin/firestore";

export type WriteTransactionOptions = {
  /**
   * How many times the Admin SDK may run the transaction before it gives up, counting the first attempt.
   * Omit it to keep the SDK's default of 5.
   */
  maxAttempts?: number;
};

/** Attempts made by transactions that failed, keyed by the error they threw. */
const failedAttempts = new WeakMap<object, number>();

export async function runFirestoreWriteTransaction<T>(
  db: Firestore,
  update: (transaction: Transaction) => Promise<T>,
  { maxAttempts }: WriteTransactionOptions = {},
) {
  let attempts = 0;
  const counted = (transaction: Transaction) => {
    attempts += 1;
    return update(transaction);
  };
  const run = () => maxAttempts === undefined ? db.runTransaction(counted) : db.runTransaction(counted, { maxAttempts });
  try {
    try {
      return await run();
    } catch (error) {
      const invalidArgument = 3;
      if (!process.env.FIRESTORE_EMULATOR_HOST || !(error instanceof Error) || !("code" in error) ||
        error.code !== invalidArgument || !error.message.endsWith("Transaction is invalid or closed.")) {
        throw error;
      }
      // After a lock timeout, the emulator can reject the SDK's retry transaction ID.
      return await run();
    }
  } catch (error) {
    if (typeof error === "object" && error !== null) failedAttempts.set(error, attempts);
    throw error;
  }
}

/**
 * Describes a failed write for server logs without its message, which can name document paths. `code` is the
 * error's status code, or "unknown" when it has none that is safe to log. `attempts` is how many times the
 * transaction ran, or `null` when the error didn't come from `runFirestoreWriteTransaction`.
 */
export function describeWriteFailure(error: unknown): { code: string; attempts: number | null } {
  const raw = typeof error === "object" && error !== null && "code" in error ? error.code : undefined;
  // Firestore uses numeric status codes. Firebase Auth codes and Node system errors have fixed names.
  const code = typeof raw === "number" && Number.isInteger(raw) ? String(raw)
    : typeof raw === "string" && raw.length <= 40 && /^(?:(?:auth|app)\/[a-z]+(?:-[a-z]+)*|E[A-Z]+)$/.test(raw) ? raw
      : "unknown";
  const attempts = typeof error === "object" && error !== null ? failedAttempts.get(error) ?? null : null;
  return { code, attempts };
}

import "server-only";

import type { Firestore, Transaction } from "firebase-admin/firestore";

export type WriteTransactionOptions = {
  /**
   * How many times the Admin SDK may run the transaction before it gives up, counting the first attempt.
   * Omit it to keep the SDK's default of 5.
   */
  maxAttempts?: number;
};

export async function runFirestoreWriteTransaction<T>(
  db: Firestore,
  update: (transaction: Transaction) => Promise<T>,
  { maxAttempts }: WriteTransactionOptions = {},
) {
  const run = () => maxAttempts === undefined ? db.runTransaction(update) : db.runTransaction(update, { maxAttempts });
  try {
    return await run();
  } catch (error) {
    const invalidArgument = 3;
    if (!process.env.FIRESTORE_EMULATOR_HOST || !(error instanceof Error) || !("code" in error) ||
      error.code !== invalidArgument || !error.message.endsWith("Transaction is invalid or closed.")) {
      throw error;
    }
    // After a lock timeout, the emulator can reject the SDK's retry transaction ID.
    return run();
  }
}


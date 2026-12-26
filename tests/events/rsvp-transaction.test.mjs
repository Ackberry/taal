import assert from "node:assert/strict";
import { existsSync } from "node:fs";
import { registerHooks } from "node:module";
import process from "node:process";
import test from "node:test";
import { fileURLToPath, pathToFileURL, URL } from "node:url";

// The modules use the app's `@/` alias and extensionless imports, which plain Node can't resolve.
const srcRoot = fileURLToPath(new URL("../../src/", import.meta.url));
registerHooks({
  resolve(specifier, context, nextResolve) {
    const fromSrc = context.parentURL?.startsWith(pathToFileURL(srcRoot).href);
    let base = null;
    if (specifier.startsWith("@/")) base = srcRoot + specifier.slice(2);
    else if (fromSrc && specifier.startsWith(".") && !/\.[cm]?[jt]sx?$/.test(specifier)) {
      base = fileURLToPath(new URL(specifier, context.parentURL));
    }
    if (base) {
      for (const candidate of [`${base}.ts`, `${base}.tsx`, `${base}/index.ts`]) {
        if (existsSync(candidate)) return nextResolve(pathToFileURL(candidate).href, context);
      }
    }
    return nextResolve(specifier, context);
  },
});

const { runFirestoreWriteTransaction } = await import("../../src/lib/firebase/firestore-transaction.ts");

/** A stand-in for Firestore that runs the update `runs` times and then settles as `outcome` says. */
function fakeDb(outcomes) {
  const calls = [];
  return {
    calls,
    async runTransaction(update, ...options) {
      calls.push(options);
      const { runs = 1, error, result = "done" } = outcomes.shift();
      for (let run = 0; run < runs; run += 1) await update({});
      if (error) throw error;
      return result;
    },
  };
}

// A Firestore-style failure whose message names documents, as real ones can.
const aborted = () => Object.assign(
  new Error("10 ABORTED: Transaction lock timeout. events/test-private-event/participants/guest-key"), { code: 10 });

test("the attempt limit reaches the SDK only when a caller sets it", async () => {
  const limited = fakeDb([{}]);
  assert.equal(await runFirestoreWriteTransaction(limited, async () => "saved", { maxAttempts: 7 }), "done");
  assert.deepEqual(limited.calls, [[{ maxAttempts: 7 }]]);

  const unchanged = fakeDb([{}]);
  await runFirestoreWriteTransaction(unchanged, async () => "saved");
  assert.deepEqual(unchanged.calls, [[]]);
});

test("the emulator's closed-transaction retry keeps the limit", async () => {
  const previous = process.env.FIRESTORE_EMULATOR_HOST;
  process.env.FIRESTORE_EMULATOR_HOST = "127.0.0.1:8080";
  try {
    const closed = Object.assign(new Error("3 INVALID_ARGUMENT: Transaction is invalid or closed."), { code: 3 });
    const db = fakeDb([{ runs: 2, error: closed }, { runs: 3, error: aborted() }]);
    await assert.rejects(runFirestoreWriteTransaction(db, async () => "saved", { maxAttempts: 7 }), { code: 10 });
    assert.deepEqual(db.calls, [[{ maxAttempts: 7 }], [{ maxAttempts: 7 }]]);
  } finally {
    if (previous === undefined) delete process.env.FIRESTORE_EMULATOR_HOST;
    else process.env.FIRESTORE_EMULATOR_HOST = previous;
  }
});


// Creates the synthetic project owner used by the host invitation suites in CI.
//
//   node scripts/ci-owner-session.mjs uid             Prints the owner's emulator UID (Auth emulator only).
//   node scripts/ci-owner-session.mjs session <file>  Signs the owner in through the running app and saves
//                                                     the session for TAAL_TEST_PROJECT_OWNER_SESSION_FILE.
//
// Start the app with TAAL_PROJECT_OWNER_UID set to the printed UID before saving the session.
import console from "node:console";
import { writeFile } from "node:fs/promises";
import process from "node:process";
import { signIn, signInToAuthEmulator } from "../tests/events/emulator-session.mjs";

const owner = { subject: "ci-project-owner", email: "ci-project-owner@example.test" };
const [command, file] = process.argv.slice(2);

if (command === "uid") {
  console.log((await signInToAuthEmulator(owner)).uid);
} else if (command === "session" && file) {
  await writeFile(file, JSON.stringify(await signIn(owner)), { mode: 0o600 });
} else {
  console.error("Usage: node scripts/ci-owner-session.mjs uid | session <file>");
  process.exitCode = 1;
}

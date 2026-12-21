import assert from "node:assert/strict";
import { randomInt, randomUUID } from "node:crypto";
import process from "node:process";
import { URLSearchParams } from "node:url";

export const appOrigin = process.env.TAAL_TEST_APP_ORIGIN ?? "http://localhost:3000";
const authOrigin = "http://127.0.0.1:9099";

/**
 * Signs in to the Auth emulator with a verified Google account. The same `subject` returns the same
 * emulator account, so a fixed subject gives a stable UID for the lifetime of the emulator.
 */
export async function signInToAuthEmulator({ subject = randomUUID(), email = `${randomUUID()}@example.test` } = {}) {
  const response = await fetch(`${authOrigin}/identitytoolkit.googleapis.com/v1/accounts:signInWithIdp?key=demo-key`, {
    method: "POST",
    headers: { "content-type": "application/json" },
    body: JSON.stringify({
      requestUri: appOrigin,
      postBody: new URLSearchParams({
        providerId: "google.com",
        id_token: JSON.stringify({ sub: subject, email, email_verified: true }),
      }).toString(),
      returnSecureToken: true,
    }),
  });
  assert.equal(response.status, 200);
  const { idToken, localId: uid } = await response.json();
  return { uid, email, idToken };
}

export async function signIn(account) {
  const { uid, email, idToken } = await signInToAuthEmulator(account);
  const session = await fetch(`${appOrigin}/api/session`, {
    method: "POST",
    headers: { origin: appOrigin, "content-type": "application/json" },
    body: JSON.stringify({ idToken }),
  });
  assert.equal(session.status, 204);
  return { uid, email, cookie: session.headers.get("set-cookie").split(";")[0], idToken };
}

/**
 * Signs in with a test U.S. phone number through the Auth emulator. Pass `line` to sign the same
 * phone account in again, for example after an admin update revoked its earlier sessions.
 */
export async function signInByPhone({ line = String(randomInt(100, 200)).padStart(4, "0") } = {}) {
  const phone = `+1202555${line}`;
  async function authRequest(action, body) {
    const response = await fetch(`${authOrigin}/identitytoolkit.googleapis.com/v1/accounts:${action}?key=demo-key`, {
      method: "POST",
      headers: { "content-type": "application/json" },
      body: JSON.stringify(body),
    });
    assert.equal(response.status, 200, await response.clone().text());
    return response.json();
  }

  const { sessionInfo } = await authRequest("sendVerificationCode", { phoneNumber: phone });
  const codes = await fetch(`${authOrigin}/emulator/v1/projects/demo-taal/verificationCodes`);
  assert.equal(codes.status, 200);
  const { verificationCodes } = await codes.json();
  const code = verificationCodes.find((entry) => entry.sessionInfo === sessionInfo)?.code;
  assert.match(code, /^[0-9]{6}$/);
  const { idToken, localId: uid } = await authRequest("signInWithPhoneNumber", { sessionInfo, code });
  const session = await fetch(`${appOrigin}/api/session`, {
    method: "POST",
    headers: { origin: appOrigin, "content-type": "application/json" },
    body: JSON.stringify({ idToken }),
  });
  assert.equal(session.status, 204);
  return {
    uid, idToken, line, cookie: session.headers.get("set-cookie").split(";")[0], formattedPhone: `(202) 555-${line}`,
  };
}

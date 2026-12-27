import console from "node:console";
import process from "node:process";

const origin = "https://taal.wtf";

function sessionPost(requestOrigin) {
  const headers = { "Content-Type": "application/json" };
  if (requestOrigin) headers.Origin = requestOrigin;
  return { method: "POST", headers, body: "{}" };
}

export async function verifyRailwayPilot(request) {
  async function check(name, path, options, status, code) {
    // Only report the check and status. Responses may contain private data.
    let response;
    try {
      response = await request(origin + path, {
        ...options,
        redirect: "manual",
        signal: globalThis.AbortSignal.timeout(10_000),
      });
    } catch {
      throw new Error(`${name}: request failed or timed out`);
    }
    if (response.status !== status) {
      throw new Error(`${name}: expected HTTP ${status}, received ${response.status}`);
    }
    if (code) {
      const body = await response.json().catch(() => null);
      if (body?.code !== code) throw new Error(`${name}: expected ${code}`);
    }
    return response;
  }

  const home = await check("Homepage", "/", { method: "GET" }, 200);
  const html = await home.text().catch(() => "");
  if (!html.includes("<h1>Sign in to Taal</h1>")) {
    throw new Error("Homepage: missing signed-out heading");
  }

  await check("Same-origin POST", "/api/session", sessionPost(origin), 400, "invalid_token_input");
  await check("Same-origin DELETE", "/api/session", { method: "DELETE", headers: { Origin: origin } }, 204);
  await check("Cross-origin POST", "/api/session", sessionPost("https://other.invalid"), 403, "invalid_origin");
  await check("Missing-origin POST", "/api/session", sessionPost(), 403, "invalid_origin");
}

if (import.meta.main) {
  try {
    await verifyRailwayPilot(globalThis.fetch);
    console.log("Railway pilot passed: signed-out homepage and four session origin checks.");
  } catch (error) {
    console.error(error.message);
    process.exitCode = 1;
  }
}

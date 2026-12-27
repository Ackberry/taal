import assert from "node:assert/strict";
import test from "node:test";
import { verifyRailwayPilot } from "../scripts/verify-railway-pilot.mjs";

const { Response } = globalThis;
const origin = "https://taal.wtf";

function responses() {
  return [
    new Response("<h1>Sign in to Taal</h1>"),
    Response.json({ code: "invalid_token_input" }, { status: 400 }),
    new Response(null, { status: 204 }),
    Response.json({ code: "invalid_origin" }, { status: 403 }),
    Response.json({ code: "invalid_origin" }, { status: 403 }),
  ];
}

test("checks the pilot directly without credentials or redirects", async () => {
  const queue = responses();
  const calls = [];
  await verifyRailwayPilot(async (url, { signal, ...options }) => {
    assert.ok(signal);
    calls.push({ url, ...options });
    return queue.shift();
  });

  const session = { url: origin + "/api/session", redirect: "manual" };
  const post = { ...session, method: "POST", body: "{}" };
  const json = { "Content-Type": "application/json" };
  assert.deepEqual(calls, [
    { url: origin + "/", method: "GET", redirect: "manual" },
    { ...post, headers: { ...json, Origin: origin } },
    { ...session, method: "DELETE", headers: { Origin: origin } },
    { ...post, headers: { ...json, Origin: "https://other.invalid" } },
    { ...post, headers: json },
  ]);
});

for (const [name, index, response, expected] of [
  ["redirect", 0, Response.redirect(origin), /Homepage.*302/],
  ["wrong page", 0, new Response("Welcome"), /missing signed-out heading/],
  ["unavailable origin", 1, new Response(null, { status: 503 }), /Same-origin POST.*503/],
  ["wrong input error", 1, Response.json({ code: "other" }, { status: 400 }), /expected invalid_token_input/],
  ["rejected sign-out", 2, new Response(null, { status: 403 }), /DELETE.*403/],
  ["allowed foreign origin", 3, new Response(null, { status: 204 }), /Cross-origin POST.*204/],
  ["generic forbidden page", 3, new Response("Forbidden", { status: 403 }), /expected invalid_origin/],
  ["missing origin accepted", 4, new Response(null, { status: 400 }), /Missing-origin POST.*400/],
]) {
  test(`rejects ${name}`, async () => {
    const queue = responses();
    queue[index] = response;
    await assert.rejects(verifyRailwayPilot(async () => queue.shift()), expected);
  });
}

test("reports network failures without printing the underlying error", async () => {
  await assert.rejects(verifyRailwayPilot(async () => {
    throw new Error("private details");
  }), { message: "Homepage: request failed or timed out" });
});

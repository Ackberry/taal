import "server-only";
import { randomUUID } from "node:crypto";

export function startServerOperation(operation: string) {
  const start = performance.now();

  return function unavailable(code: string, message: string) {
    const referenceId = randomUUID();
    console.error(JSON.stringify({
      level: "error",
      operation,
      referenceId,
      elapsedMs: Math.round(performance.now() - start),
      code,
    }));

    return Response.json({ code, message: `${message} Reference: ${referenceId}`, referenceId }, {
      status: 503,
      headers: { "Cache-Control": "no-store" },
    });
  };
}

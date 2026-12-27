import type { ServerType } from "@hono/node-server";
import type { RunRegistry } from "@ownbot/runner/executor/run-registry.ts";

// Allow for an in-flight discovery probe (900ms), the 1s pause, the next probe,
// and Caddy's 1s cache before closing the listener.
export const API_HEALTH_WITHDRAWAL_MS = 4_000;

export function createApiDrain(fetch: (request: Request) => Response | Promise<Response>, ready: () => boolean) {
  let phase: "serving" | "withdrawing" | "stopped" = "serving";
  return {
    fetch(request: Request) {
      if (!ready() || phase === "stopped" || (phase === "withdrawing" && new URL(request.url).pathname === "/health")) {
        return new Response(null, { status: 503 });
      }
      return fetch(request);
    },
    stopAccepting(withdrawalMs: number) {
      if (phase !== "serving") return;
      if (withdrawalMs === 0) {
        phase = "stopped";
        return Promise.resolve();
      }
      phase = "withdrawing";
      return new Promise<void>((resolve) => setTimeout(() => {
        phase = "stopped";
        resolve();
      }, withdrawalMs));
    },
  };
}

/**
 * Stop accepting requests and give existing streams their drain window before closing them. Only a caller
 * that owns an in-process registry drains local runs. Durable runs belong to the worker and
 * continue across an API restart. The caller closes its database after the server closes.
 */
export async function shutdownServer(input: { server: ServerType; drainMs?: number } & ({ runs: RunRegistry; graceMs: number } | { runs?: undefined })): Promise<void> {
  const closed = new Promise<void>((resolve) => input.server.close(() => resolve()));
  if (input.runs) await input.runs.shutdown(input.graceMs);
  if (input.drainMs) {
    let timer: ReturnType<typeof setTimeout> | undefined;
    await Promise.race([closed, new Promise<void>((resolve) => { timer = setTimeout(resolve, input.drainMs); })]);
    clearTimeout(timer);
  }
  if ("closeAllConnections" in input.server) input.server.closeAllConnections();
  await closed;
}

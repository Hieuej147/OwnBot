import type { ServerType } from "@hono/node-server";
import type { RunRegistry } from "@ownbot/runner/executor/run-registry.ts";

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

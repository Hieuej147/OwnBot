import type { ServerType } from "@hono/node-server";
import type { RunRegistry } from "@ownbot/runner/executor/run-registry.ts";

/**
 * Stop accepting requests and close the remaining SSE or keep-alive connections. Only a caller
 * that owns an in-process registry drains local runs. Durable runs belong to the worker and
 * continue across an API restart. The caller closes its database after the server closes.
 */
export async function shutdownServer(input: { server: ServerType } & ({ runs: RunRegistry; graceMs: number } | { runs?: undefined })): Promise<void> {
  const closed = new Promise<void>((resolve) => input.server.close(() => resolve()));
  if (input.runs) await input.runs.shutdown(input.graceMs);
  if ("closeAllConnections" in input.server) input.server.closeAllConnections();
  await closed;
}

import { createServer } from "node:http";
import { PROMETHEUS_CONTENT_TYPE } from "@ownbot/contracts";
import { renderDatabaseMetrics, renderRunDispatchMetrics } from "@ownbot/db";
import { logEvent } from "../logging/logger.ts";
import { renderRunMetrics } from "./run-metrics.ts";

export function readMetricsPort(raw: string | undefined): number | undefined {
  if (!raw?.trim()) return;
  const value = Number(raw);
  if (!/^\d+$/.test(raw.trim()) || !Number.isInteger(value) || value < 0 || value > 65_535) {
    throw new Error("METRICS_PORT must be an integer between 0 and 65535");
  }
  return value;
}

export function startMetricsServer(role: "api" | "worker", port: number | undefined, collect?: () => string | Promise<string>) {
  if (port === undefined) return;
  let pending: Promise<string> | undefined;
  const server = createServer((request, response) => {
    if (request.method !== "GET" || request.url !== "/metrics" || !/^127\.0\.0\.1(?::\d+)?$/.test(request.headers.host ?? "")) {
      response.writeHead(404).end();
      return;
    }
    pending ??= Promise.resolve().then(collect).then((extra) =>
      renderDatabaseMetrics() + renderRunDispatchMetrics() + renderRunMetrics() + (extra ?? ""),
    ).finally(() => { pending = undefined; });
    const timer = setTimeout(() => response.writeHead(503).end(), 2_000);
    void pending.then((body) => {
      if (!response.writableEnded) response.writeHead(200, {
        "content-type": PROMETHEUS_CONTENT_TYPE, "cache-control": "no-store",
      }).end(body);
    }, () => {
      logEvent({ event: "metrics.failed", role, reason: "collect" });
      if (!response.writableEnded) response.writeHead(503).end();
    }).finally(() => clearTimeout(timer));
  });
  server.on("error", () => logEvent({ event: "metrics.failed", role, reason: "listen" }));
  server.listen(port, "127.0.0.1", () => {
    const address = server.address();
    if (address && typeof address !== "string") logEvent({ event: "metrics.listening", role, port: address.port });
  });
  return () => {
    const closed = new Promise<void>((resolve) => server.close(() => resolve()));
    server.closeAllConnections();
    return closed;
  };
}

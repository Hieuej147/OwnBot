import { Hono } from "hono";
import { afterEach, describe, expect, test } from "vitest";
import { McpServerError } from "../services/mcp-servers.ts";
import { type LogCapture, captureLogs } from "@ownbot/runner/logging/memory-sink.ts";
import { colorize, consoleColor } from "@ownbot/runner/logging/console-sink.ts";
import { RequestError, logRequestRefused, mapHttpError } from "./errors.ts";

/** The web shows only that something went wrong; the specific reason of a refusal is in the server log. */

let logs: LogCapture | undefined;
afterEach(() => {
  logs?.restore();
  logs = undefined;
});

function appThrowing(error: () => Error): Hono {
  const app = new Hono();
  app.post("/api/connections/composio/connect/:state", () => {
    throw error();
  });
  app.onError((cause, c) => {
    const mapped = mapHttpError(cause);
    if (mapped) logRequestRefused(c, mapped);
    if (mapped?.kind === "json") return c.json(mapped.body, mapped.status);
    return c.json({ error: "internal_error" }, 500);
  });
  return app;
}

describe("http.request_refused", () => {
  test("logs the code and reason with the route pattern, never the path that held a token", async () => {
    logs = captureLogs();
    const app = appThrowing(() => new McpServerError("invalid_endpoint_url", { reason: "origin_not_allowed" }));

    const response = await app.request("/api/connections/composio/connect/secret-state-token-123", { method: "POST" });

    expect(response.status).toBe(400);
    expect(logs.events).toEqual([
      expect.objectContaining({
        event: "http.request_refused",
        method: "POST",
        route: "/api/connections/composio/connect/:state",
        status: 400,
        code: "invalid_endpoint_url",
        reason: "origin_not_allowed",
      }),
    ]);
    expect(JSON.stringify(logs.events)).not.toContain("secret-state-token-123");
  });

  test("a refused body logs the names of its fields, never the values or messages", async () => {
    logs = captureLogs();
    const issues = [{ path: "endpoint", message: "an endpoint has no query: https://x/?api_key=value-sentinel" }];
    const app = appThrowing(() => new RequestError("invalid_body", { issues }));

    await app.request("/api/connections/composio/connect/s", { method: "POST" });

    expect(logs.events).toEqual([expect.objectContaining({ code: "invalid_body", fields: ["endpoint"] })]);
    expect(JSON.stringify(logs.events)).not.toContain("value-sentinel");
  });
});

describe("console colours", () => {
  test("each level has its colour, around the whole line", () => {
    expect(colorize('{"event":"x"}', "error")).toBe('\u001b[31m{"event":"x"}\u001b[0m');
    expect(colorize("l", "warn")).toBe("\u001b[33ml\u001b[0m");
    expect(colorize("l", "info")).toBe("\u001b[36ml\u001b[0m");
    expect(colorize("l", "debug")).toBe("\u001b[90ml\u001b[0m");
  });

  test.each([
    [{}, true, true],
    [{}, false, false],
    [{ LOG_COLOR: "off" }, true, false],
    [{ LOG_COLOR: "on" }, false, true],
    [{ LOG_COLOR: " ON " }, false, true],
  ])("LOG_COLOR %j on a terminal %s → %s", (env, tty, expected) => {
    expect(consoleColor(env, tty)).toBe(expected);
  });
});

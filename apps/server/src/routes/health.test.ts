import { afterEach, describe, expect, test, vi } from "vitest";
import type { Db } from "@ownbot/db";
import { createApp } from "../app.ts";
import { captureLogs } from "@ownbot/runner/logging/memory-sink.ts";
import { createHealthService } from "../services/health.ts";
import { healthRoutes } from "./health.ts";

const SECRET = "postgres://user:hunter2@db.internal.example:5432/ownbot";

function fakeDb(execute: () => Promise<unknown>): Db {
  return { execute } as unknown as Db;
}

afterEach(() => {
  vi.restoreAllMocks();
});

describe("GET /health with an unavailable database", () => {
  test("returns 503 with only status and db when the query fails", async () => {
    vi.spyOn(console, "error").mockImplementation(() => {});
    const db = fakeDb(() => Promise.reject(new Error(`connect ECONNREFUSED ${SECRET}`)));
    const app = createApp({ durable: false, db });

    const res = await app.request("/health");

    expect(res.status).toBe(503);
    const text = await res.text();
    expect(res.headers.get("content-type")).toBe("application/json");
    expect(text).toBe(JSON.stringify({ status: "error", db: "down" }));
    expect(text).not.toContain("hunter2");
    expect(text).not.toContain("db.internal.example");
    expect(text).not.toContain("ECONNREFUSED");
  });

  test("returns 503 when the query hangs past the timeout", async () => {
    vi.spyOn(console, "error").mockImplementation(() => {});
    const db = fakeDb(() => new Promise(() => {}));
    const app = healthRoutes(createHealthService({ db, timeoutMs: 50 }));

    const res = await app.request("/");

    expect(res.status).toBe(503);
    expect(await res.json()).toEqual({ status: "error", db: "down" });
  });

  test.each([
    [
      "an Error whose cause has a throwing getter",
      () =>
        new Error("down", {
          cause: {
            get boom(): never {
              throw new Error("getter");
            },
          },
        }),
      "Error",
    ],
    [
      "a revoked Proxy",
      () => {
        const { proxy, revoke } = Proxy.revocable({}, {});
        revoke();
        return proxy;
      },
      "TypeError",
    ],
  ])("returns 503 when the ping fails with %s, which the log cannot redact", async (_name, failure, logFailure) => {
    const logs = captureLogs();
    try {
      const app = createApp({ durable: false, db: fakeDb(() => Promise.reject(failure())) });

      const res = await app.request("/health");

      expect(res.status).toBe(503);
      expect(await res.json()).toEqual({ status: "error", db: "down" });
      expect(logs.events).toEqual([{ event: "health.db_unavailable", logFailure }]);
    } finally {
      logs.restore();
    }
  });

  test("needs no auth headers", async () => {
    vi.spyOn(console, "error").mockImplementation(() => {});
    const app = createApp({ durable: false, db: fakeDb(() => Promise.reject(new Error("down"))) });

    const res = await app.request("/health");

    expect(res.status).toBe(503);
  });
});

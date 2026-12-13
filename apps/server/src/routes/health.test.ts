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
  vi.useRealTimers();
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
    vi.useFakeTimers();
    vi.spyOn(console, "error").mockImplementation(() => {});
    const db = fakeDb(() => new Promise(() => {}));
    const app = healthRoutes(createHealthService({ db, timeoutMs: 50 }));

    const pending = app.request("/");
    await vi.advanceTimersByTimeAsync(50);
    const res = await pending;

    expect(res.status).toBe(503);
    expect(await res.json()).toEqual({ status: "error", db: "down" });
  });

  test("shares a timed-out probe until it settles and reports recovery", async () => {
    vi.useFakeTimers();
    vi.spyOn(console, "error").mockImplementation(() => {});
    let finishProbe!: () => void;
    const probe = new Promise<void>((resolve) => { finishProbe = resolve; });
    const execute = vi.fn(() => probe);
    const app = healthRoutes(createHealthService({ db: fakeDb(execute), timeoutMs: 50 }));

    const requests = Array.from({ length: 8 }, () => app.request("/"));
    await vi.advanceTimersByTimeAsync(50);
    for (const response of await Promise.all(requests)) {
      expect(response.status).toBe(503);
      expect(await response.json()).toEqual({ status: "error", db: "down" });
    }
    expect(execute).toHaveBeenCalledOnce();

    // The response deadline and cache window both pass while the same query is pending.
    await vi.advanceTimersByTimeAsync(5_000);
    const later = app.request("/");
    await vi.advanceTimersByTimeAsync(50);
    expect((await later).status).toBe(503);
    expect(execute).toHaveBeenCalledOnce();

    finishProbe();
    await vi.advanceTimersByTimeAsync(0);
    const recovered = await app.request("/");
    expect(recovered.status).toBe(200);
    expect(await recovered.json()).toEqual({ status: "ok", db: "ok" });
    expect(execute).toHaveBeenCalledOnce();
  });

  test("caches failure and success briefly, then checks the database again", async () => {
    vi.useFakeTimers();
    vi.spyOn(console, "error").mockImplementation(() => {});
    const execute = vi.fn(async () => {}).mockRejectedValueOnce(new Error("down"));
    const app = healthRoutes(createHealthService({ db: fakeDb(execute) }));

    expect((await app.request("/")).status).toBe(503);
    expect((await app.request("/")).status).toBe(503);
    expect(execute).toHaveBeenCalledOnce();

    await vi.advanceTimersByTimeAsync(1_001);
    expect((await app.request("/")).status).toBe(200);
    expect((await app.request("/")).status).toBe(200);
    expect(execute).toHaveBeenCalledTimes(2);

    await vi.advanceTimersByTimeAsync(1_001);
    expect((await app.request("/")).status).toBe(200);
    expect(execute).toHaveBeenCalledTimes(3);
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

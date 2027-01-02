import { readFileSync, readdirSync } from "node:fs";
import { join } from "node:path";
import { fileURLToPath } from "node:url";
import { afterEach, describe, expect, test, vi } from "vitest";
import { createConsoleSink } from "./console-sink.ts";
import { EVENT_LEVELS, createLogger } from "./logger.ts";
import { createMemorySink } from "./memory-sink.ts";

afterEach(() => {
  vi.restoreAllMocks();
});

const run = { threadId: "t-1", runId: "r-1" };

describe("createLogger", () => {
  test("every event has a level (the map is exhaustive by type)", () => {
    expect(new Set(Object.values(EVENT_LEVELS))).toEqual(new Set(["debug", "info", "warn", "error"]));
    expect(EVENT_LEVELS["run.internal_error"]).toBe("error");
    expect(EVENT_LEVELS["remote.run_failed"]).toBe("warn");
    expect(EVENT_LEVELS["run.failed"]).toBe("info");
    expect(EVENT_LEVELS["remote.frames_dropped"]).toBe("debug");
  });

  test("the process roots and legacy characterization log exactly the typed events", () => {
    const roots = [fileURLToPath(new URL("..", import.meta.url)), ...["server", "worker", "supervisor", "model-gateway"].map((app) =>
      fileURLToPath(new URL(`../../../../apps/${app}/src/`, import.meta.url))),
      // Every process opens its pool through the db package, which reports saturation itself.
      fileURLToPath(new URL("../../../../packages/db/src/", import.meta.url))];
    const names = new Set<string>();
    for (const root of roots) for (const file of readdirSync(root, { recursive: true, encoding: "utf8" })) {
      if (!file.endsWith(".ts") || file.endsWith(".test.ts") || file.startsWith("logging")) continue;
      const source = readFileSync(join(root, file), "utf8");
      for (const match of source.matchAll(/event: "([a-z_]+(?:\.[a-z_]+)+)"/g)) names.add(match[1]!);
      for (const match of source.matchAll(/"(supervisor\.[a-z_]+)"/g)) names.add(match[1]!);
      if (source.includes("`auth.library_${level}`")) {
        for (const level of ["debug", "info", "warn", "error"]) names.add(`auth.library_${level}`);
      }
      if (source.includes("`provider.${command.action}`")) {
        for (const action of ["install", "update", "rollback"]) names.add(`provider.${action}`);
      }
    }
    // Historical recovery events remain part of characterization, outside either production root.
    for (const file of ["legacy-recovery.ts", "legacy-schedule-worker.ts"]) {
      const legacy = readFileSync(fileURLToPath(new URL(`../../../../packages/testkit/src/${file}`, import.meta.url)), "utf8");
      for (const match of legacy.matchAll(/event: "([a-z_]+\.[a-z_]+)"/g)) names.add(match[1]!);
    }
    expect([...names].sort()).toEqual(Object.keys(EVENT_LEVELS).sort());
  });

  test("records the event redacted, at its level, with the logger's and the async context's bindings", async () => {
    const sink = createMemorySink();
    const logger = createLogger({ sink }).child({ component: "test" });

    await logger.withContext({ correlationId: "c-1" }, async () => {
      await Promise.resolve();
      logger.child({ correlationId: "ignored-by-context" }).log({ event: "run.refused", ...run, reason: "unknown_interrupt" });
      logger.withContext({ extra: "x" }, () => logger.log({ event: "remote.frames_dropped", ...run, dropped: { CUSTOM: 1 } }));
    });
    logger.log({ event: "server.listening", port: 3000 });

    expect(sink.records).toEqual([
      {
        level: "warn",
        entry: { event: "run.refused", ...run, reason: "unknown_interrupt" },
        context: { component: "test", correlationId: "c-1" },
      },
      {
        level: "debug",
        entry: { event: "remote.frames_dropped", ...run, dropped: { CUSTOM: 1 } },
        context: { component: "test", correlationId: "c-1", extra: "x" },
      },
      { level: "info", entry: { event: "server.listening", port: 3000 }, context: { component: "test" } },
    ]);
  });

  test("a sink that throws never fails the caller", () => {
    const logger = createLogger({
      sink: {
        write() {
          throw new Error("EPIPE");
        },
      },
    });
    expect(() => logger.log({ event: "server.listening", port: 1 })).not.toThrow();
  });

  test("a value redaction cannot read is logged as a minimal record naming the failure, never thrown", () => {
    const sink = createMemorySink();
    const logger = createLogger({ sink }).child({ component: "test" });
    const getterFailure = new Error("SENTINELMESSAGE");
    getterFailure.name = "GetterError sentinel.person@example.com";
    const cause = {
      get boom(): never {
        throw getterFailure;
      },
    };
    const { proxy, revoke } = Proxy.revocable({}, {});
    revoke();

    logger.withContext({ correlationId: "c-3" }, () => {
      expect(() => logger.log({ event: "http.internal_error", error: new Error("outer", { cause }) })).not.toThrow();
      expect(() => logger.log({ event: "health.db_unavailable", error: proxy })).not.toThrow();
    });

    const context = { component: "test", correlationId: "c-3" };
    expect(sink.records).toEqual([
      { level: "error", entry: { event: "http.internal_error", logFailure: "GetterError [Redacted]" }, context },
      { level: "error", entry: { event: "health.db_unavailable", logFailure: "TypeError" }, context },
    ]);
    expect(JSON.stringify(sink.records)).not.toContain("SENTINEL");
  });

  test("bindings that cannot be copied leave the fallback record without context", () => {
    const sink = createMemorySink();
    const bindings = {
      get component(): string {
        throw new Error("binding");
      },
    };

    expect(() => createLogger({ sink, bindings }).log({ event: "server.listening", port: 1 })).not.toThrow();
    expect(sink.records).toEqual([{ level: "info", entry: { event: "server.listening", logFailure: "Error" }, context: {} }]);
  });

  test("a failure whose own name cannot be read is still logged", () => {
    const sink = createMemorySink();
    const { proxy: thrown, revoke } = Proxy.revocable({}, {});
    revoke();
    const error = {
      get boom(): never {
        throw thrown;
      },
    };

    expect(() => createLogger({ sink }).log({ event: "http.internal_error", error })).not.toThrow();
    expect(sink.records).toEqual([{ level: "error", entry: { event: "http.internal_error", logFailure: "unknown" }, context: {} }]);
  });
});

describe("createConsoleSink", () => {
  test("one JSON line per record, event first; error → console.error, warn → console.warn, else console.log", () => {
    const out = { log: vi.spyOn(console, "log").mockImplementation(() => {}), warn: vi.spyOn(console, "warn").mockImplementation(() => {}), error: vi.spyOn(console, "error").mockImplementation(() => {}) };
    const logger = createLogger({ sink: createConsoleSink() });

    logger.withContext({ correlationId: "c-2" }, () => {
      logger.log({ event: "usage.write_failed", ...run, reason: "timeout" });
      logger.log({ event: "run.fenced", ...run, current: "cancelled" });
      logger.log({ event: "runs.settled_orphans", count: 2 });
      logger.log({ event: "remote.frames_dropped", ...run, dropped: { CUSTOM: 1 } });
    });

    expect(out.error.mock.calls).toEqual([['{"event":"usage.write_failed","level":"error","correlationId":"c-2","threadId":"t-1","runId":"r-1","reason":"timeout"}']]);
    expect(out.warn.mock.calls).toEqual([['{"event":"run.fenced","level":"warn","correlationId":"c-2","threadId":"t-1","runId":"r-1","current":"cancelled"}']]);
    expect(out.log.mock.calls).toEqual([
      ['{"event":"runs.settled_orphans","level":"info","correlationId":"c-2","count":2}'],
      ['{"event":"remote.frames_dropped","level":"debug","correlationId":"c-2","threadId":"t-1","runId":"r-1","dropped":{"CUSTOM":1}}'],
    ]);
  });
});

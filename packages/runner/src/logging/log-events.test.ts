import { afterEach, beforeEach, describe, expect, test } from "vitest";
import type { BaseEvent } from "@ag-ui/core";
import type { Db } from "@ownbot/db";
import { createApp } from "../../../../apps/server/src/app.ts";
import type { RunEventPipeline } from "../executor/event-pipeline.ts";
import { RunRegistry } from "../executor/run-registry.ts";
import { type LogCapture, captureLogs } from "./memory-sink.ts";

/**
 * The server's log lines that no other test pins: the unexpected errors of
 * app.onError and the health check, request correlation, and the run registry's lines. Sentinel
 * secrets sit in a raw Error's message and cause, a URL, a header and an API key.
 */

const SENTINEL = {
  key: "sk-or-v1-SENTINELKEY0123456789",
  url: "https://user:SENTINELPASS@provider.internal.example/v1/chat?key=SENTINELQUERY",
  bearer: "SENTINELBEARER",
  apiKey: "SENTINELAPIKEY",
  params: "SENTINELPARAM",
};

/** An error the way a provider SDK or the database driver throws one: every sentinel inside. */
function sentinelError(): Error {
  const cause = new Error(`connect failed ${SENTINEL.url}\nparams: ${SENTINEL.params}`);
  return Object.assign(new Error(`provider said ${SENTINEL.key} (Authorization: Bearer ${SENTINEL.bearer})`, { cause }), {
    url: SENTINEL.url,
    headers: { authorization: `Bearer ${SENTINEL.bearer}`, "x-api-key": SENTINEL.apiKey },
    apiKey: SENTINEL.apiKey,
  });
}

function fakeDb(execute: () => Promise<unknown>): Db {
  return { execute } as unknown as Db;
}

let logs: LogCapture;

beforeEach(() => {
  logs = captureLogs();
});

afterEach(() => {
  logs.restore();
});

/** The sentinel error as the serializer logs it: name, filtered message, frames, cause; nothing else. */
const serializedSentinel = {
  name: "Error",
  message: "provider said [Redacted] (Authorization: Bearer [Redacted])",
  stack: expect.stringMatching(/^\s+at /),
  cause: { name: "Error", message: "connect failed [Redacted]", stack: expect.stringMatching(/^\s+at /) },
};

function expectNoSentinel(): void {
  for (const secret of Object.values(SENTINEL)) expect(logs.output()).not.toContain(secret);
}

describe("app.onError: an error no route maps", () => {
  test("is logged once through the serializer, error level, no sentinel", async () => {
    const app = createApp({ durable: false, db: fakeDb(async () => []) });
    app.get("/__test/boom", () => {
      throw sentinelError();
    });

    const response = await app.request("/__test/boom");

    expect(response.status).toBe(500);
    expect(await response.json()).toEqual({ error: "internal_error" });
    expect(logs.events).toEqual([{ event: "http.internal_error", error: serializedSentinel }]);
    expect(logs.records.map((record) => record.level)).toEqual(["error"]);
    expectNoSentinel();
  });
});

describe("GET /health with the database down", () => {
  test("logs health.db_unavailable through the serializer, no sentinel", async () => {
    const app = createApp({ durable: false, db: fakeDb(() => Promise.reject(sentinelError())) });

    const response = await app.request("/health");

    expect(response.status).toBe(503);
    expect(logs.events).toEqual([{ event: "health.db_unavailable", error: serializedSentinel }]);
    expect(logs.records.map((record) => record.level)).toEqual(["error"]);
    expectNoSentinel();
  });
});

describe("request correlation", () => {
  function appWithRoutes() {
    const app = createApp({ durable: false, db: fakeDb(async () => []) });
    app.get("/__test/boom", () => {
      throw new Error("boom");
    });
    app.get("/__test/own", () => new Response("own", { headers: { "x-kept": "1" } }));
    app.get("/__test/sse", () => new Response("data: {}\n\n", { headers: { "content-type": "text/event-stream" } }));
    return app;
  }

  test("a plain x-request-id is echoed on every response and carried by what the request logs", async () => {
    const app = appWithRoutes();
    for (const path of ["/health", "/__test/own", "/__test/sse", "/__test/boom", "/__test/missing"]) {
      const response = await app.request(path, { headers: { "x-request-id": "req-1.a:b_c" } });
      expect(response.headers.get("x-request-id"), path).toBe("req-1.a:b_c");
    }
    expect(logs.records.map((record) => [record.entry.event, record.context])).toEqual([
      ["http.internal_error", { correlationId: "req-1.a:b_c" }],
    ]);
  });

  test("a missing or unsafe x-request-id is replaced by a UUID, never logged", async () => {
    const app = appWithRoutes();
    const sent = ["", "a b", "x".repeat(129), 'inject"},{"event":"forged"'];
    const echoed: string[] = [];
    for (const value of [undefined, ...sent]) {
      const response = await app.request("/__test/boom", value === undefined ? {} : { headers: { "x-request-id": value } });
      echoed.push(response.headers.get("x-request-id") ?? "");
    }
    for (const id of echoed) expect(id).toMatch(/^[0-9a-f-]{36}$/);
    expect(new Set(echoed).size).toBe(echoed.length);
    expect(logs.records.map((record) => record.context.correlationId)).toEqual(echoed);
    expect(logs.output()).not.toContain("forged");
  });
});

describe("run registry", () => {
  const ids = { threadId: crypto.randomUUID(), runId: crypto.randomUUID(), userId: crypto.randomUUID() };

  /** A pipeline that hands its listener to the test; `lastSeq` > 0 makes an attachment read stored rows. */
  function pipeline(lastSeq = 0): { pipeline: RunEventPipeline; send: (frame: BaseEvent) => void } {
    let listener: ((frame: BaseEvent) => void) | undefined;
    return {
      pipeline: {
        watchActivity: () => () => {},
        attach(next: (frame: BaseEvent) => void) {
          listener = next;
          return { lastSeq, tail: [], detach() {} };
        },
      } as unknown as RunEventPipeline,
      send: (frame) => listener?.(frame),
    };
  }

  test("run.play_failed: the run's play rejected", async () => {
    const runs = new RunRegistry({ db: {} as Db });
    runs.start({ ...ids, play: () => ({ pipeline: pipeline().pipeline, done: Promise.reject(new RangeError(SENTINEL.key)) }) });
    await runs.drain();

    expect(logs.events).toEqual([{ event: "run.play_failed", threadId: ids.threadId, runId: ids.runId, errorName: "RangeError" }]);
    expect(logs.output()).not.toContain(SENTINEL.key);
  });

  test("run.attach_failed: the stored frames could not be read", async () => {
    let finish!: () => void;
    const runs = new RunRegistry({ db: {} as Db });
    runs.start({ ...ids, play: () => ({ pipeline: pipeline(3).pipeline, done: new Promise<void>((resolve) => (finish = resolve)) }) });

    const attachment = runs.attach(ids.threadId, ids.userId)!;
    expect(await attachment.frames.next()).toEqual({ done: true, value: undefined });
    finish();
    await runs.drain();

    expect(logs.events).toEqual([{ event: "run.attach_failed", threadId: ids.threadId, runId: ids.runId, errorName: "TypeError" }]);
  });

  test("run.listener_dropped: a listener too far behind", async () => {
    let finish!: () => void;
    const played = pipeline();
    const runs = new RunRegistry({ db: {} as Db, listenerQueueMax: 1 });
    runs.start({ ...ids, play: () => ({ pipeline: played.pipeline, done: new Promise<void>((resolve) => (finish = resolve)) }) });

    runs.attach(ids.threadId, ids.userId);
    played.send({ type: "TEXT_MESSAGE_CONTENT" } as BaseEvent);
    played.send({ type: "TEXT_MESSAGE_CONTENT" } as BaseEvent);
    finish();
    await runs.drain();

    expect(logs.events).toEqual([{ event: "run.listener_dropped", threadId: ids.threadId, runId: ids.runId }]);
  });
});

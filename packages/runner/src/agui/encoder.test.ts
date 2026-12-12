import { EventType, type BaseEvent } from "@ag-ui/core";
import { describe, expect, test } from "vitest";
import { sseResponse } from "./encoder.ts";

/** Once sseResponse made the response, a failing source cannot change status or body. */
describe("sseResponse when the source fails", () => {
  const started = { type: EventType.RUN_STARTED, threadId: "t", runId: "r" } as BaseEvent;

  test("before the first frame: 200 with SSE headers and an empty body", async () => {
    async function* source(): AsyncGenerator<BaseEvent> {
      throw new Error("source failed");
    }
    const response = sseResponse(source());
    expect(response.status).toBe(200);
    expect(Object.fromEntries(response.headers)).toEqual({
      "content-type": "text/event-stream",
      "cache-control": "no-cache",
      connection: "keep-alive",
    });
    expect(await response.text()).toBe("");
  });

  test("after a frame: the frames already sent, then the stream ends with nothing added", async () => {
    async function* source(): AsyncGenerator<BaseEvent> {
      yield started;
      throw new Error("source failed");
    }
    const response = sseResponse(source());
    expect(response.status).toBe(200);
    expect(await response.text()).toBe(`data: ${JSON.stringify(started)}\n\n`);
  });
});

import { HTTPException } from "hono/http-exception";
import { describe, expect, test } from "vitest";
import { IsolationError, ThreadBusyError } from "@ownbot/db";
import { RunInputError } from "@ownbot/runner/agui/run-input.ts";
import { IngressError } from "@ownbot/runner/agui/ingress.ts";
import { DialRefusedError } from "@ownbot/runner/executor/agent-runtime.ts";
import { FrameRefusedError, RunRefusedError, ThreadArchivedError, ThreadBotMismatchError } from "@ownbot/runner/executor/run-executor.ts";
import { GuardedHttpError } from "@ownbot/adapters";
import { SseError } from "@ownbot/adapters";
import { RequestError, mapHttpError } from "./errors.ts";

describe("mapHttpError", () => {
  test("an HTTPException answers its own response", async () => {
    const mapped = mapHttpError(new HTTPException(401, { message: "unknown dev actor" }));
    expect(mapped?.kind).toBe("response");
    const response = (mapped as { response: Response }).response;
    expect(response.status).toBe(401);
    expect(await response.text()).toBe("unknown dev actor");
  });

  test.each([
    [new RequestError("not_found"), 404, { error: "not_found" }],
    [new RequestError("invalid_body", { issues: [{ path: "name", message: "Required" }] }), 400, { error: "invalid_body", issues: [{ path: "name", message: "Required" }] }],
    [new RequestError("run_finished", { status: "completed" }), 409, { error: "run_finished", status: "completed" }],
    [new IsolationError("thread t is not a thread of user u"), 404, { error: "not_found" }],
    [new RunInputError("invalid RunAgentInput body"), 400, { error: "invalid RunAgentInput body" }],
    [new ThreadArchivedError("t"), 409, { error: "thread_archived" }],
    [new ThreadBotMismatchError("t", "b"), 409, { error: "thread_bot_mismatch" }],
    [new ThreadBusyError("t"), 409, { error: "thread_busy" }],
    [new RunRefusedError("unknown_interrupt"), 400, { error: "unknown_interrupt" }],
    [new RunRefusedError("interrupt_expired"), 409, { error: "interrupt_expired" }],
  ])("%s", (error, status, body) => {
    const mapped = mapHttpError(error);
    expect(mapped).toEqual({ kind: "json", status, body });
    // Key order is part of the bytes on the wire.
    expect(JSON.stringify((mapped as { body: unknown }).body)).toBe(JSON.stringify(body));
  });

  test("the isolation message never reaches the body", () => {
    expect(JSON.stringify(mapHttpError(new IsolationError("thread t of user u")))).not.toContain("user u");
  });

  test.each([
    new Error("boom"),
    new IngressError("invalid_event"),
    new SseError("event_too_large"),
    new Error("provider failed"),
    new GuardedHttpError("connect_failed"),
    new DialRefusedError(),
    new FrameRefusedError("unknown_message"),
    "not an error",
    undefined,
  ])("no response for %s: the caller answers an opaque 500", (error) => {
    expect(mapHttpError(error)).toBeNull();
  });
});

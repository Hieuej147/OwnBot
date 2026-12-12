import { describe, expect, onTestFinished, test } from "vitest";
import { captureLogs } from "../logging/memory-sink.ts";
import { INTERNAL_ERROR_MESSAGE_LIMIT, loggableErrorMessage, stackFrames } from "../logging/redact.ts";
import { logInternalError } from "./internal-error.ts";

const SENTINEL = "SENTINEL-internal-error-91c2";

/** The message shape of drizzle-orm 0.45.3 DrizzleQueryError (drizzle-orm/errors.js:10-20). */
function drizzleQueryError(query: string, params: unknown[]): Error {
  return new Error(`Failed query: ${query}\nparams: ${params}`);
}

describe("loggableErrorMessage", () => {
  test("drops drizzle's params part and everything after it", () => {
    const error = drizzleQueryError('select * from "threads" where "id" = $1', [SENTINEL]);

    expect(error.message).toContain(SENTINEL);
    expect(loggableErrorMessage(error.message)).toBe(
      'Failed query: select * from "threads" where "id" = $1',
    );
  });

  test("keeps a message without params, truncated to the limit in code points", () => {
    expect(loggableErrorMessage("boom")).toBe("boom");
    const long = "é".repeat(INTERNAL_ERROR_MESSAGE_LIMIT + 10);
    expect(Array.from(loggableErrorMessage(long))).toHaveLength(INTERNAL_ERROR_MESSAGE_LIMIT);
    const emoji = "😀".repeat(INTERNAL_ERROR_MESSAGE_LIMIT + 1);
    expect(loggableErrorMessage(emoji)).toBe("😀".repeat(INTERNAL_ERROR_MESSAGE_LIMIT));
  });
});

describe("stackFrames", () => {
  test("keeps the call frames and drops the header that repeats the message", () => {
    const error = new Error(`Failed query: x\nparams: ${SENTINEL}`);
    const frames = stackFrames(error.stack);

    expect(frames).toBeDefined();
    expect(frames).not.toContain(SENTINEL);
    expect(frames!.split("\n").every((line) => /^\s+at /.test(line))).toBe(true);
  });

  test("no stack or no frames → undefined", () => {
    expect(stackFrames(undefined)).toBeUndefined();
    expect(stackFrames(`Error: ${SENTINEL}`)).toBeUndefined();
  });
});

describe("logInternalError", () => {
  test("logs one JSON line with the filtered message and frames, never the params", () => {
    const logs = captureLogs();
    onTestFinished(() => logs.restore());
    const error = drizzleQueryError("insert into x values ($1)", [SENTINEL]);

    logInternalError({
      threadId: "t",
      runId: "r",
      errorName: error.name,
      message: error.message,
      stack: error.stack,
    });

    expect(logs.events).toEqual([
      {
        event: "run.internal_error",
        threadId: "t",
        runId: "r",
        errorName: "Error",
        message: "Failed query: insert into x values ($1)",
        stack: expect.stringMatching(/^\s+at /),
      },
    ]);
    expect(logs.output()).not.toContain(SENTINEL);
  });
});

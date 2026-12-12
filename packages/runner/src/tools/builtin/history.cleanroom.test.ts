import { expect, test } from "vitest";
import { historyRead, historySearch } from "./history.ts";

test("history search accepts valid time windows and trims multilingual queries", () => {
  for (const after of ["18h", "3d", "2032-02-29", "2030-02-28T08:15:00+07:00"]) {
    expect(historySearch.inputSchema.parse({ query: "  số lượng  ", after })).toMatchObject({ query: "số lượng", after });
  }
  for (const after of ["next Tuesday", "3q", "2031-02-29", "2030-01-01T25:00:00Z"]) {
    expect(historySearch.inputSchema.safeParse({ after }).success).toBe(false);
  }
  expect(historySearch.inputSchema.parse({})).toEqual({});
});

test("read starts at a message or continues an opaque cursor", () => {
  const threadId = crypto.randomUUID();
  const messageId = crypto.randomUUID();
  expect(historyRead.inputSchema.parse({ threadId, messageId })).toEqual({ threadId, messageId });
  expect(historyRead.inputSchema.parse({ cursor: "server-issued-token" })).toEqual({ cursor: "server-issued-token" });
  expect(historyRead.inputSchema.safeParse({ messageId, cursor: "server-issued-token" }).success).toBe(false);
  expect(historyRead).toMatchObject({ name: "history_read", intent: "read", exposure: "deferred" });
});

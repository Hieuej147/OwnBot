import { expect, test } from "vitest";
import { AgentModelReplySchema, modelResponseHeaders } from "./sandbox.ts";

const quota = {
  "anthropic-ratelimit-unified-status": "allowed",
  "anthropic-ratelimit-unified-5h-utilization": "0.42",
  "anthropic-ratelimit-unified-7d-reset": "1798761600",
  "x-codex-primary-used-percent": "37",
  "x-codex-primary-window-minutes": "300",
  "x-codex-secondary-reset-at": "1798761600",
  "x-codex-credits-has-credits": "false",
};

test("model replies keep the type, retry delay and plan usage headers a provider CLI reads", () => {
  const headers = modelResponseHeaders(Object.entries({
    ...quota, "content-type": "text/event-stream", "retry-after": "9",
    "set-cookie": "session=fixture", "x-codex-turn-state": "fixture-state", "x-request-id": "fixture-id",
    "anthropic-organization-id": "fixture-org", "x-codex-primary-used-percent-extra\n": "1",
  }));
  expect(headers).toEqual({ ...quota, "content-type": "text/event-stream", "retry-after": "9" });
  expect(AgentModelReplySchema.parse({ type: "model_head", id: 1, status: 200, headers })).toMatchObject({ headers });
});

test("plan usage values stay short printable text and the header count stays bounded", () => {
  expect(modelResponseHeaders([["x-codex-primary-used-percent", "4\r\nset-cookie: a=b"]])).toEqual({});
  expect(modelResponseHeaders([["anthropic-ratelimit-unified-status", "x".repeat(257)]])).toEqual({});
  const many = Array.from({ length: 80 }, (_, index) => [`anthropic-ratelimit-unified-fixture-${index}`, "1"] as const);
  expect(Object.keys(modelResponseHeaders(many))).toHaveLength(48);
  for (const headers of [{ "x-request-id": "fixture" }, { "x-codex-turn-state": "fixture" }]) {
    expect(AgentModelReplySchema.safeParse({ type: "model_head", id: 1, status: 200, headers }).success).toBe(false);
  }
});

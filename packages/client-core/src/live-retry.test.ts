import { PROVIDER_RETRY_EVENT } from "@ownbot/contracts";
import { afterEach, expect, test } from "vitest";
import { clearProviderRetry, noteProviderRetryFrame, providerRetryLabel } from "./live-retry.ts";

const threadId = "thread";
const runId = "run";
const notice = { type: "CUSTOM", name: PROVIDER_RETRY_EVENT, value: { attempt: 2 } };

afterEach(() => clearProviderRetry(threadId, runId));

test.each(["TEXT_MESSAGE_CONTENT", "REASONING_MESSAGE_CONTENT", "TOOL_CALL_RESULT", "RUN_FINISHED", "RUN_ERROR"])(
  "retry status clears on %s only for the run that owns it", (type) => {
    noteProviderRetryFrame(threadId, runId, notice);
    expect(providerRetryLabel(threadId)).toBe("Reconnecting to the provider… (attempt 2)");
    noteProviderRetryFrame(threadId, "previous", { type });
    expect(providerRetryLabel(threadId)).toBeDefined();
    noteProviderRetryFrame(threadId, runId, { type });
    expect(providerRetryLabel(threadId)).toBeUndefined();
  },
);

test("invalid retry payloads are ignored and count-free retries are shown", () => {
  noteProviderRetryFrame(threadId, runId, { ...notice, value: { attempt: "2" } });
  expect(providerRetryLabel(threadId)).toBeUndefined();
  noteProviderRetryFrame(threadId, runId, { ...notice, value: {} });
  noteProviderRetryFrame(threadId, runId, { type: "CUSTOM", name: "other" });
  expect(providerRetryLabel(threadId)).toBe("Reconnecting to the provider…");
});

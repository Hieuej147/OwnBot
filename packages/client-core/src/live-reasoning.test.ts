import { EventType, type BaseEvent } from "@ag-ui/client";
import { afterEach, expect, test } from "vitest";
import { clearLiveReasoning, noteReasoningFrame, reasoningFlags } from "./live-reasoning.js";

afterEach(() => { clearLiveReasoning("one"); clearLiveReasoning("two"); });

test("reasoning flags are scoped to their thread and clearing one run preserves the others", () => {
  const part = { type: "reasoning" as const, text: "Thought", providerMetadata: { agui: { reasoningId: "span" } } };
  noteReasoningFrame("one", "first", {
    type: EventType.REASONING_MESSAGE_END, messageId: "span", metadata: { ownbot: { truncated: true } },
  } as BaseEvent);
  noteReasoningFrame("one", "second", {
    type: EventType.REASONING_MESSAGE_END, messageId: "other", metadata: { ownbot: { interrupted: true } },
  } as BaseEvent);
  expect(reasoningFlags(part, "one")).toEqual({ truncated: true, interrupted: false });
  expect(reasoningFlags(part, "two")).toEqual({ truncated: false, interrupted: false });
  clearLiveReasoning("one", "first");
  expect(reasoningFlags(part, "one")).toEqual({ truncated: false, interrupted: false });
  expect(reasoningFlags({ ...part, providerMetadata: { agui: { reasoningId: "other" } } }, "one")).toEqual({ truncated: false, interrupted: true });
});

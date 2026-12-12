import { expect, test } from "vitest";
import type { BaseEvent } from "@ag-ui/client";
import type { ThreadHistoryMessage } from "@ownbot/contracts";
import { toThreadMessages } from "./history-messages.js";
import { foldResumeEvents } from "./resume-fold.ts";

test("replayed reasoning parts have the same order and timing as streamed parts", () => {
  const frames = [
    { type: "REASONING_MESSAGE_START", messageId: "r", timestamp: 1000 },
    { type: "REASONING_MESSAGE_CONTENT", messageId: "r", delta: "thought" },
    { type: "REASONING_MESSAGE_END", messageId: "r", timestamp: 1500, metadata: { ownbot: { truncated: true, interrupted: false } } },
    { type: "TEXT_MESSAGE_START", messageId: "a", role: "assistant" },
    { type: "TEXT_MESSAGE_CONTENT", messageId: "a", delta: "answer" },
    { type: "RUN_FINISHED", threadId: "t", runId: "run" },
  ] as BaseEvent[];
  const base = { createdAt: new Date(0).toISOString(), runId: "run", reactions: [] };
  const rows: ThreadHistoryMessage[] = [
    { ...base, id: "r", parentId: null, role: "reasoning", content: "thought", reasoning: { startedAt: 1000, endedAt: 1500, spanId: "r", truncated: true, interrupted: false } },
    { ...base, id: "a", parentId: "r", role: "assistant", content: "answer" },
  ];
  const replay = toThreadMessages(rows, "a");
  expect(replay.messages).toHaveLength(1);
  expect(replay.messages[0]?.message.content).toEqual(foldResumeEvents(frames).content);
  expect(replay.messages[0]?.parentId).toBeNull();
});

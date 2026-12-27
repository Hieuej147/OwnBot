import { describe, expect, test } from "vitest";
import { ThreadHistoryResponseSchema } from "./thread-history.ts";

const response = () => ({
  messages: [
    {
      id: "assistant-1",
      parentId: "user-1",
      role: "assistant",
      content: "Working on it.",
      toolCalls: [
        {
          id: "task-1",
          type: "function",
          function: { name: "task", arguments: "{}" },
        },
      ],
      interrupts: [
        {
          id: "interrupt-1",
          reason: "tool_call",
          toolCallId: "task-1",
          metadata: {
            ownbot: {
              kind: "remote_approval",
              toolCallId: "task-1",
              subagentRunId: "subagent-1",
            },
          },
        },
      ],
      subagents: [
        {
          subagentRunId: "subagent-1",
          name: "researcher",
          parentToolCallId: "task-1",
          status: "suspended",
        },
      ],
      createdAt: "2026-10-28T10:00:00.000Z",
      reactions: [{ emoji: "👍", count: 1, reacted: true }],
    },
  ],
  headId: "assistant-1",
  activeRun: { runId: "run-1", startSeq: 41 },
});

describe("ThreadHistoryResponseSchema", () => {
  test("accepts the current parent, head, subagent, approval and active-run contract", () => {
    expect(ThreadHistoryResponseSchema.parse(response())).toEqual(response());
    expect(ThreadHistoryResponseSchema.parse({ messages: [], headId: null, activeRun: null })).toEqual({
      messages: [],
      headId: null,
      activeRun: null,
    });
  });

  test.each(["routine", "handoff"])("preserves the %s source of an active run", (source) => {
    const input = { ...response(), routineThread: true, activeRun: { ...response().activeRun, source } };
    expect(ThreadHistoryResponseSchema.parse(input)).toEqual(input);
  });

  test("accepts additive fields without exposing them to current consumers", () => {
    const input = response();
    const parsed = ThreadHistoryResponseSchema.parse({
      ...input,
      futureResponseField: true,
      activeRun: { ...input.activeRun, futureRunField: "ignored" },
      messages: [{ ...input.messages[0], futureMessageField: { value: 1 } }],
    });

    expect(parsed).toEqual(input);
  });

  test("requires an ISO creation timestamp on strict skill questions", () => {
    const question = {
      id: crypto.randomUUID(), kind: "create", status: "saved",
      draft: {
        name: "weekly-report", description: "Prepare the weekly report", whenToUse: "On reporting day",
        steps: ["Verify dates"], checks: [], askFirst: [],
        source: { threadId: crypto.randomUUID(), turnIds: [crypto.randomUUID()] },
      },
    };
    const history = (entry: unknown) => ({ ...response(), skillLearning: { canSave: true, questions: [entry] } });
    const timed = { ...question, createdAt: "2026-11-26T10:00:00.000Z" };
    expect(ThreadHistoryResponseSchema.parse(history(timed)).skillLearning?.questions).toEqual([timed]);
    expect(ThreadHistoryResponseSchema.safeParse(history(question)).success).toBe(false);
    expect(ThreadHistoryResponseSchema.safeParse(history({ ...timed, createdAt: "yesterday" })).success).toBe(false);
    expect(ThreadHistoryResponseSchema.safeParse(history({ ...timed, extra: true })).success).toBe(false);
  });

  test.each([
    ["messages", { headId: null }],
    ["headId", { messages: [] }],
    ["message id", { ...response(), messages: [{ ...response().messages[0], id: 7 }] }],
    ["parentId", { ...response(), messages: [{ ...response().messages[0], parentId: 7 }] }],
    ["activeRun.runId", { ...response(), activeRun: { runId: null, startSeq: 41 } }],
    ["activeRun.startSeq", { ...response(), activeRun: { runId: "run-1", startSeq: "41" } }],
  ])("rejects a missing or invalid %s", (_name, input) => {
    expect(ThreadHistoryResponseSchema.safeParse(input).success).toBe(false);
  });
});

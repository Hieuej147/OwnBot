import { describe, expect, test } from "vitest";
import type { StoredEvent } from "./project.ts";
import { type StoredMessageRow, compareInterrupts, compareProjection } from "./projection-check.ts";

const R = "22222222-2222-4222-8222-222222222222";
const at = (second: number) => new Date(Date.UTC(2026, 9, 15, 10, 0, second));

function event(seq: number, type: string, payload: unknown): StoredEvent {
  return { seq, type, payload, runId: R, createdAt: at(seq) };
}

function row(id: string, role: string, text: string, extra: Partial<StoredMessageRow> = {}): StoredMessageRow {
  return {
    id,
    role,
    content: { text },
    runId: role === "user" ? null : R,
    parentId: null,
    createdAt: at(0),
    ...extra,
  };
}

const legacyLog = [
  event(1, "run.started", { runId: R }),
  event(2, "thread.progress", { runId: R, messageId: "a1", delta: "old" }),
  event(3, "run.completed", { runId: R }),
];

const agUiLog = [
  event(4, "RUN_STARTED", {
    type: "RUN_STARTED",
    input: { messages: [{ id: "u2", role: "user", content: "new" }] },
  }),
  event(5, "ownbot.message.linked", { type: "ownbot.message.linked", messageId: "u2", parentId: "a1" }),
  event(6, "TEXT_MESSAGE_START", { type: "TEXT_MESSAGE_START", messageId: "a2", role: "assistant" }),
  event(7, "ownbot.message.linked", { type: "ownbot.message.linked", messageId: "a2", parentId: "u2" }),
  event(8, "TEXT_MESSAGE_CONTENT", { type: "TEXT_MESSAGE_CONTENT", messageId: "a2", delta: "reply" }),
];

/**
 * The messages rows of the thread the logs above describe (u1 predates the AG-UI log; a1 is a
 * legacy row whose content is a bare string).
 */
const rows = [
  row("u1", "user", "hi", { createdAt: at(1) }),
  row("a1", "assistant", "", { content: "old", parentId: "u1", createdAt: at(2) }),
  row("u2", "user", "new", { parentId: "a1", createdAt: at(4) }),
  row("a2", "assistant", "reply", { parentId: "u2", createdAt: at(6) }),
];

describe("compareProjection", () => {
  test("legacy then AG-UI: legacy user skipped, legacy parent ignored, everything else equal", () => {
    expect(compareProjection([...legacyLog, ...agUiLog], rows)).toEqual({
      problems: [],
      compared: 3,
      skippedLegacyUsers: 1,
      hasLegacyEvents: true,
      hasAgUiEvents: true,
    });
  });

  test("names the message and field that differ, never the content", () => {
    const tampered = rows.map((stored) =>
      stored.id === "a2" ? { ...stored, content: { text: "secret edit" }, parentId: "u1" } : stored,
    );
    const { problems } = compareProjection([...legacyLog, ...agUiLog], tampered);

    expect(problems).toEqual(["a2: text, parentId"]);
    expect(problems.join(" ")).not.toContain("secret");
  });

  test("a stored message the log does not have, or an extra projected one, is reported by id", () => {
    expect(compareProjection([...legacyLog, ...agUiLog], rows.slice(0, 3)).problems).toEqual([
      "ids differ: not projected [], not stored [a2]",
    ]);
    // A user row after the AG-UI log started is not legacy: it should have been logged.
    const unlogged = [...rows, row("u3", "user", "lost", { createdAt: at(9) })];
    expect(compareProjection([...legacyLog, ...agUiLog], unlogged).problems).toEqual([
      "ids differ: not projected [u3], not stored []",
    ]);
  });

  test("the same messages in another order", () => {
    const swapped = [rows[0]!, rows[1]!, rows[3]!, rows[2]!];
    expect(compareProjection([...legacyLog, ...agUiLog], swapped).problems).toEqual(["order differs"]);
  });

  test("AG-UI parents are compared; legacy ones are not", () => {
    const wrongLegacyParent = rows.map((stored) =>
      stored.id === "a1" ? { ...stored, parentId: null } : stored,
    );
    expect(compareProjection([...legacyLog, ...agUiLog], wrongLegacyParent).problems).toEqual([]);
  });
});

describe("compareProjection — tool calls", () => {
  const toolLog = [
    event(1, "RUN_STARTED", {
      type: "RUN_STARTED",
      input: { messages: [{ id: "u1", role: "user", content: "rename it" }] },
    }),
    event(2, "ownbot.message.linked", { type: "ownbot.message.linked", messageId: "u1", parentId: null }),
    event(3, "TOOL_CALL_START", {
      type: "TOOL_CALL_START",
      toolCallId: "tc1",
      toolCallName: "rename_thread",
      parentMessageId: "a1",
    }),
    event(4, "ownbot.message.linked", { type: "ownbot.message.linked", messageId: "a1", parentId: "u1" }),
    event(5, "TOOL_CALL_ARGS", { type: "TOOL_CALL_ARGS", toolCallId: "tc1", delta: '{"title":"Trip"}' }),
    event(6, "TOOL_CALL_END", { type: "TOOL_CALL_END", toolCallId: "tc1" }),
    event(7, "TOOL_CALL_RESULT", {
      type: "TOOL_CALL_RESULT",
      messageId: "t1",
      toolCallId: "tc1",
      content: "The user rejected this action.",
      role: "tool",
      metadata: { ownbot: { error: "rejected" } },
    }),
    event(8, "ownbot.message.linked", { type: "ownbot.message.linked", messageId: "t1", parentId: "a1" }),
  ];
  const toolCalls = [{ id: "tc1", type: "function", function: { name: "rename_thread", arguments: '{"title":"Trip"}' } }];
  const toolRows = [
    row("u1", "user", "rename it", { createdAt: at(1) }),
    row("a1", "assistant", "", { content: { text: "", toolCalls }, parentId: "u1", createdAt: at(3) }),
    row("t1", "tool", "", {
      content: { toolCallId: "tc1", content: "The user rejected this action.", error: "rejected" },
      parentId: "a1",
      createdAt: at(7),
    }),
  ];

  test("assistant tool calls and the tool message match their rows", () => {
    expect(compareProjection(toolLog, toolRows)).toEqual({
      problems: [],
      compared: 3,
      skippedLegacyUsers: 0,
      hasLegacyEvents: false,
      hasAgUiEvents: true,
    });
  });

  test("each differing tool field is named, never its value", () => {
    const tampered = toolRows.map((stored) => {
      if (stored.id === "a1") {
        return {
          ...stored,
          content: { text: "", toolCalls: [{ ...toolCalls[0]!, function: { name: "rename_thread", arguments: "{SECRET}" } }] },
        };
      }
      if (stored.id === "t1") return { ...stored, content: { toolCallId: "tc2", content: "SECRET" } };
      return stored;
    });
    const { problems } = compareProjection(toolLog, tampered);

    expect(problems).toEqual(["a1: toolCalls", "t1: toolCallId, toolContent, toolError"]);
    expect(problems.join(" ")).not.toContain("SECRET");
  });

  test("an empty tool call list is the same as none", () => {
    const withEmpty = rows.map((stored) =>
      stored.id === "a2" ? { ...stored, content: { text: "reply", toolCalls: [] } } : stored,
    );
    expect(compareProjection([...legacyLog, ...agUiLog], withEmpty).problems).toEqual([]);
  });
});

describe("compareInterrupts", () => {
  const call = (id: string) => ({ id, type: "function", function: { name: "rename_thread", arguments: "{}" } });
  const anchor = row("m1", "assistant", "", { content: { text: "", toolCalls: [call("c1"), call("c2")] } });
  const finished = (interrupts: unknown[]) =>
    event(9, "RUN_FINISHED", { type: "RUN_FINISHED", outcome: { type: "interrupt", interrupts } });
  const stored = (id: string, toolCallId: string, extra: object = {}) => ({ id, runId: R, toolCallId, anchorMessageId: "m1", ...extra });

  test("each stored interrupt was sent by its run with its call, and its anchor holds the call", () => {
    const log = [finished([{ id: "i1", toolCallId: "c1" }, { id: "i2", toolCallId: "c2" }])];
    expect(compareInterrupts(log, [stored("i1", "c1"), stored("i2", "c2")], [anchor])).toEqual([]);
  });

  test("reports by interrupt id and field: not sent, not stored, other run, other call, anchor without the call", () => {
    const log = [finished([{ id: "i1", toolCallId: "c9" }, { id: "i3", toolCallId: "c1" }, { id: "i4", toolCallId: "c2" }])];
    const problems = compareInterrupts(
      log,
      [stored("i1", "c1"), stored("i2", "c2"), stored("i4", "c2", { runId: "other", anchorMessageId: "missing" })],
      [anchor],
    );
    expect(problems).toEqual([
      "interrupt i1: toolCallId",
      "interrupt i2: not sent",
      "interrupt i4: runId, anchor",
      "interrupt i3: not stored",
    ]);
  });

  test("a success outcome sends no interrupt", () => {
    expect(compareInterrupts([event(9, "RUN_FINISHED", { outcome: { type: "success" } })], [], [anchor])).toEqual([]);
  });
});

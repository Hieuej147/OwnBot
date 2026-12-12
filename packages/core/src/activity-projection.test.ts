import { describe, expect, test } from "vitest";
import { applySandboxCommandPatch } from "@ownbot/contracts";
import { readMessageContent, toMessageContent } from "./message.ts";
import { type StoredEvent, projectMessages, touchedMessageContents } from "./project.ts";

const R = "22222222-2222-4222-8222-222222222222";

function log(rows: Array<[string, Record<string, unknown>]>): StoredEvent[] {
  return rows.map(([type, payload], index) => ({ seq: index + 1, type, payload: { type, ...payload }, runId: R, createdAt: new Date(Date.UTC(2026, 10, 9, 10, 0, index)) }));
}

const snapshot = (messageId: string, toolCallId: string) =>
  ["ACTIVITY_SNAPSHOT", { messageId, activityType: "sandbox.command", content: { toolCallId, status: "running", chunks: [] }, replace: true }] as [string, Record<string, unknown>];
const delta = (messageId: string, patch: unknown[]) => ["ACTIVITY_DELTA", { messageId, activityType: "sandbox.command", patch }] as [string, Record<string, unknown>];
const chunk = (stream: string, text: string) => ({ op: "add", path: "/chunks/-", value: { stream, text } });

const call = (id: string): Array<[string, Record<string, unknown>]> => [
  ["TOOL_CALL_START", { toolCallId: id, toolCallName: "run_command", parentMessageId: "assistant-1" }],
  ["TOOL_CALL_ARGS", { toolCallId: id, delta: '{"command":"ls"}' }],
  ["TOOL_CALL_END", { toolCallId: id }],
];

describe("sandbox.command activity projection", () => {
  test("the activity goes on its call's tool message, deltas applied in order; another call keeps none", () => {
    const events = log([
      ["TEXT_MESSAGE_START", { messageId: "assistant-1", role: "assistant" }],
      ...call("call_1"),
      ...call("call_2"),
      snapshot("act-1", "call_1"),
      delta("act-1", [chunk("stdout", "a\n")]),
      delta("act-1", [chunk("stderr", "b\n"), chunk("stdout", "c\n")]),
      delta("act-1", [{ op: "replace", path: "/status", value: "completed" }, { op: "add", path: "/exitCode", value: 0 }, { op: "add", path: "/truncated", value: false }]),
      ["TOOL_CALL_RESULT", { messageId: "tool-1", toolCallId: "call_1", content: '{"exitCode":0}', role: "tool" }],
      ["TOOL_CALL_RESULT", { messageId: "tool-2", toolCallId: "call_2", content: "{}", role: "tool" }],
    ]);
    const projected = projectMessages(events);
    const tool1 = projected.find((message) => message.id === "tool-1")!;
    expect(tool1.activity).toEqual({
      messageId: "act-1",
      activityType: "sandbox.command",
      content: {
        toolCallId: "call_1", status: "completed", exitCode: 0, truncated: false,
        chunks: [{ stream: "stdout", text: "a\n" }, { stream: "stderr", text: "b\n" }, { stream: "stdout", text: "c\n" }],
      },
    });
    expect(projected.find((message) => message.id === "tool-2")!.activity).toBeUndefined();
    // Stored and read back as it was projected; the AG-UI tool message (transcript) never holds it.
    const stored = toMessageContent("tool", tool1);
    expect(readMessageContent(stored).activity).toEqual(tool1.activity);
    expect(touchedMessageContents(events, events.slice(-2)).find((entry) => entry.id === "tool-1")?.content).toEqual(stored);
  });

  test("a delta that does not apply is skipped whole, as a client skips it", () => {
    const events = log([
      ...call("call_1"),
      snapshot("act-1", "call_1"),
      delta("act-1", [chunk("stdout", "kept"), { op: "remove", path: "/chunks/0" }]),
      delta("act-1", [chunk("stdout", "x".repeat(9000))]),
      delta("act-1", [chunk("stdout", "ok")]),
      ["TOOL_CALL_RESULT", { messageId: "tool-1", toolCallId: "call_1", content: "{}", role: "tool" }],
    ]);
    expect(projectMessages(events).find((message) => message.id === "tool-1")!.activity?.content.chunks).toEqual([{ stream: "stdout", text: "ok" }]);
  });

  test("an activity of another type, or a malformed one, is not projected", () => {
    const events = log([
      ...call("call_1"),
      ["ACTIVITY_SNAPSHOT", { messageId: "act-1", activityType: "mcp-apps", content: { toolCallId: "call_1", status: "running", chunks: [] } }],
      ["ACTIVITY_SNAPSHOT", { messageId: "act-2", activityType: "sandbox.command", content: { toolCallId: "call_1", status: "running", chunks: [], extra: 1 } }],
      ["TOOL_CALL_RESULT", { messageId: "tool-1", toolCallId: "call_1", content: "{}", role: "tool" }],
    ]);
    expect(projectMessages(events).find((message) => message.id === "tool-1")!.activity).toBeUndefined();
  });

  test("applySandboxCommandPatch refuses operations OwnBot never sends and broken bounds", () => {
    const content = { toolCallId: "c", status: "running" as const, chunks: [] };
    expect(applySandboxCommandPatch(content, [{ op: "replace", path: "/toolCallId", value: "other" }])).toBeNull();
    expect(applySandboxCommandPatch(content, [{ op: "add", path: "/chunks/0", value: { stream: "stdout", text: "x" } }])).toBeNull();
    expect(applySandboxCommandPatch(content, [{ op: "add", path: "/chunks/-", value: { stream: "stdin", text: "x" } }])).toBeNull();
    expect(applySandboxCommandPatch(content, "not a patch")).toBeNull();
    expect(applySandboxCommandPatch(content, [chunk("stdout", "hi")])).toEqual({ ...content, chunks: [{ stream: "stdout", text: "hi" }] });
    expect(content.chunks).toEqual([]);
  });
});

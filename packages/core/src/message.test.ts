import * as fc from "fast-check";
import { describe, expect, test } from "vitest";
import { MESSAGE_ROLES, type MessageRole, isSetupMessage, readMessageContent, toAgUiMessage, toMessageContent, withoutSetupMessages } from "./message.ts";
import { projectMessages } from "./project.ts";

const call = (id: string, name: string, argumentsText: string) => ({
  id,
  type: "function" as const,
  function: { name, arguments: argumentsText },
});

describe("toAgUiMessage", () => {
  test("user and system rows: text becomes content; a legacy string row is its own text", () => {
    expect(toAgUiMessage({ id: "u1", role: "user", content: { text: "xin chào" } })).toEqual({
      id: "u1",
      role: "user",
      content: "xin chào",
    });
    expect(toAgUiMessage({ id: "u0", role: "user", content: "legacy" })).toEqual({
      id: "u0",
      role: "user",
      content: "legacy",
    });
    expect(toAgUiMessage({ id: "s1", role: "system", content: { text: "be brief" } })).toEqual({
      id: "s1",
      role: "system",
      content: "be brief",
    });
  });

  test("assistant rows carry their tool calls only when they have them", () => {
    expect(toAgUiMessage({ id: "a1", role: "assistant", content: { text: "hi" } })).toEqual({
      id: "a1",
      role: "assistant",
      content: "hi",
    });
    const toolCalls = [call("tc1", "rename_thread", '{"title":"Trip"}')];
    expect(toAgUiMessage({ id: "a2", role: "assistant", content: { text: "", toolCalls } })).toEqual({
      id: "a2",
      role: "assistant",
      content: "",
      toolCalls,
    });
  });

  test("tool rows: content, toolCallId and error; no text", () => {
    expect(
      toAgUiMessage({
        id: "t1",
        role: "tool",
        content: { toolCallId: "tc1", content: "The user rejected this action.", error: "rejected" },
      }),
    ).toEqual({
      id: "t1",
      role: "tool",
      content: "The user rejected this action.",
      toolCallId: "tc1",
      error: "rejected",
    });
    expect(toAgUiMessage({ id: "t2", role: "tool", content: { toolCallId: "tc2", content: "42" } })).toEqual({
      id: "t2",
      role: "tool",
      content: "42",
      toolCallId: "tc2",
    });
  });

  test("only the AG-UI fields come out: unknown keys and malformed tool calls are dropped", () => {
    const message = toAgUiMessage({
      id: "a1",
      role: "assistant",
      content: {
        text: "ok",
        secret: "SENTINEL",
        toolCalls: [
          { ...call("tc1", "get_current_time", "{}"), extra: "SENTINEL" },
          { id: "tc2", type: "function", function: { name: "x" } },
          { id: 3, type: "function", function: { name: "x", arguments: "{}" } },
          null,
        ],
      },
    });
    expect(message).toEqual({ id: "a1", role: "assistant", content: "ok", toolCalls: [call("tc1", "get_current_time", "{}")] });
    expect(JSON.stringify(message)).not.toContain("SENTINEL");
  });

  test("a role OwnBot does not store is null", () => {
    expect(toAgUiMessage({ id: "x", role: "reasoning", content: { text: "hm" } })).toBeNull();
  });
});

describe("readMessageContent", () => {
  test("non-object content and wrongly typed fields read as empty", () => {
    expect(readMessageContent(null)).toEqual({ text: "" });
    expect(readMessageContent(["text"])).toEqual({ text: "" });
    expect(readMessageContent({ text: 1, toolCallId: 2, content: null, error: false })).toEqual({ text: "" });
  });

  test("property: a MESSAGES_SNAPSHOT of toAgUiMessage(row) projects to the row's content fields", () => {
    const toolCall = fc.record({
      id: fc.string(),
      type: fc.constant("function" as const),
      function: fc.record({ name: fc.string(), arguments: fc.string() }),
    });
    const row = fc.oneof(
      fc.record({ role: fc.constantFrom("user", "system"), content: fc.record({ text: fc.string() }) }),
      fc.record({
        role: fc.constant("assistant"),
        content: fc.record({ text: fc.string(), toolCalls: fc.array(toolCall, { maxLength: 3 }) }, { requiredKeys: ["text"] }),
      }),
      fc.record({
        role: fc.constant("tool"),
        content: fc.record(
          { toolCallId: fc.string(), content: fc.string(), error: fc.string() },
          { requiredKeys: ["toolCallId", "content"] },
        ),
      }),
    );
    fc.assert(
      fc.property(row, ({ role, content }) => {
        const message = toAgUiMessage({ id: "m1", role, content });
        const [projected] = projectMessages([
          {
            seq: 1,
            type: "MESSAGES_SNAPSHOT",
            payload: { type: "MESSAGES_SNAPSHOT", messages: [message] },
            runId: null,
            createdAt: new Date(0),
          },
        ]);
        const { id: _id, role: _role, runId: _runId, parentId: _parentId, createdAt: _createdAt, ...fields } =
          projected!;
        expect(fields).toEqual(readMessageContent(content));
      }),
    );
  });
});

describe("toMessageContent", () => {
  test("each role's messages.content shape", () => {
    expect(toMessageContent("user", { text: "xin chào" })).toEqual({ text: "xin chào" });
    expect(toMessageContent("assistant", { text: "hi", toolCalls: [] })).toEqual({ text: "hi" });
    expect(toMessageContent("assistant", { text: "", toolCalls: [call("tc1", "f", "{}")] })).toEqual({
      text: "",
      toolCalls: [call("tc1", "f", "{}")],
    });
    expect(toMessageContent("tool", { text: "", toolCallId: "tc1", toolContent: "no", toolError: "rejected" })).toEqual({
      toolCallId: "tc1",
      content: "no",
      error: "rejected",
    });
  });

  test("readMessageContent reads back what it writes", () => {
    const toolCall = fc.record({
      id: fc.string(),
      type: fc.constant("function" as const),
      function: fc.record({ name: fc.string(), arguments: fc.string() }),
    });
    const fields = fc.record(
      {
        text: fc.string({ unit: "grapheme" }),
        toolCalls: fc.array(toolCall, { minLength: 1, maxLength: 3 }),
        toolCallId: fc.string(),
        toolContent: fc.string({ unit: "grapheme" }),
        toolError: fc.string(),
      },
      { requiredKeys: ["text"] },
    );
    fc.assert(
      fc.property(fc.constantFrom(...([...MESSAGE_ROLES] as MessageRole[])), fields, (role, value) => {
        const read = readMessageContent(toMessageContent(role, value));
        if (role === "tool") {
          expect(read).toEqual({
            text: "",
            toolCallId: value.toolCallId ?? "",
            toolContent: value.toolContent ?? "",
            ...(value.toolError !== undefined ? { toolError: value.toolError } : {}),
          });
        } else {
          expect(read).toEqual({
            text: value.text,
            ...(role === "assistant" && value.toolCalls ? { toolCalls: value.toolCalls } : {}),
          });
        }
      }),
      { numRuns: 500 },
    );
  });
});

describe("provider state", () => {
  const providerState = [
    { target: { kind: "tool_call", toolCallId: "c1" }, source: { kind: "remote", origin: "https://agent.example" }, value: "opaque" },
  ];

  test("is read from messages.content, but never part of the AG-UI message a client or transcript gets", () => {
    const content = {
      text: "",
      toolCalls: [{ id: "c1", type: "function", function: { name: "t", arguments: "{}" } }],
      providerState,
    };
    expect(readMessageContent(content).providerState).toEqual(providerState);
    const message = toAgUiMessage({ id: "a1", role: "assistant", content });
    expect(JSON.stringify(message)).not.toContain("opaque");
  });

  test("malformed entries are dropped and extra fields are not carried", () => {
    const content = {
      text: "",
      providerState: [
        { ...providerState[0], extra: "no" },
        { target: { kind: "tool_call" }, source: { kind: "remote", origin: "o" }, value: "x" },
        { target: { kind: "message" }, source: { kind: "other" }, value: "x" },
        { target: { kind: "message" }, source: { kind: "remote", origin: "o" }, value: 1 },
      ],
    };
    expect(readMessageContent(content).providerState).toEqual(providerState);
  });
});

test("setup messages reach no person: left out with their children re-parented and the head moved", () => {
  const rows = [
    { id: "s", role: "user", content: { text: "setup", setup: true }, parentId: null },
    { id: "a", role: "assistant", content: { text: "hi" }, parentId: "s" },
    { id: "u", role: "user", content: { text: "next" }, parentId: "a" },
  ];
  expect(isSetupMessage(rows[0]!)).toBe(true);
  expect(isSetupMessage({ role: "assistant", content: { text: "x", setup: true } })).toBe(false);
  expect(readMessageContent(rows[0]!.content).setup).toBe(true);
  expect(toMessageContent("user", { text: "setup", setup: true })).toEqual({ text: "setup", setup: true });
  const visible = withoutSetupMessages(rows, "u");
  expect(visible.rows.map((row) => [row.id, row.parentId])).toEqual([["a", null], ["u", "a"]]);
  expect(visible.headId).toBe("u");
  expect(withoutSetupMessages(rows.slice(0, 1), "s")).toEqual({ rows: [], headId: null });
});

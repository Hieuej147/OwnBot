import { A2UI_ACTIVITY, A2UI_CATALOG, MESSAGE_ATTACHMENTS_EVENT, THREAD_MARKED_UNREAD_EVENT, THREAD_REPLY_EVENT, type A2uiSurface } from "@ownbot/contracts";
import { describe, expect, test } from "vitest";
import { isSubagentMessage, readMessageContent, toMessageContent } from "./message.ts";
import { createRunMessageProjection, type StoredEvent, projectMessages, touchedMessageContents } from "./project.ts";

const T = "11111111-1111-4111-8111-111111111111";
const R = "22222222-2222-4222-8222-222222222222";
const R2 = "33333333-3333-4333-8333-333333333333";

const at = (seq: number) => new Date(Date.UTC(2026, 9, 15, 10, 0, seq));

/** Log rows in order, seq from `first`; each row is [type, payload] or [type, payload, runId]. */
function log(rows: Array<[string, unknown] | [string, unknown, string | null]>, first = 1): StoredEvent[] {
  return rows.map(([type, payload, runId], index) => ({
    seq: first + index,
    type,
    payload,
    runId: runId === undefined ? R : runId,
    createdAt: at(first + index),
  }));
}

test("thread read markers leave streamed text chunks in the same message", () => {
  const rows = log([
    ["TEXT_MESSAGE_CHUNK", { messageId: "reply", role: "assistant", delta: "First " }],
    [THREAD_REPLY_EVENT, null, null],
    [THREAD_MARKED_UNREAD_EVENT, null, null],
    ["TEXT_MESSAGE_CHUNK", { delta: "and last." }],
  ]);
  expect(projectMessages(rows)).toEqual([expect.objectContaining({ id: "reply", text: "First and last." })]);
});

test("a reply attachment event updates only the assistant message in its own run", () => {
  const file = { artifactId: T, name: "report.txt", mediaType: "text/plain", sizeBytes: 5 };
  const payload = { name: MESSAGE_ATTACHMENTS_EVENT, messageId: "reply", value: [file] };
  const rows = log([
    ["TEXT_MESSAGE_START", { messageId: "reply", role: "assistant" }],
    ["TEXT_MESSAGE_CONTENT", { messageId: "reply", delta: "Report" }],
    ["TEXT_MESSAGE_END", { messageId: "reply" }],
    ["CUSTOM", payload],
    ["CUSTOM", { ...payload, value: [] }, R2],
  ]);
  expect(touchedMessageContents(rows, [rows[3]!])).toEqual([{ id: "reply", content: { text: "Report", attachments: [file] } }]);
});

test("surface mutations in a later run preserve the original message and replay its latest revision", () => {
  const surface: A2uiSurface = {
    surfaceId: T, anchorMessageId: "original", toolCallId: "show", revision: 1, botName: "Planner", summary: "Original summary.",
    catalogId: A2UI_CATALOG, catalogRevision: 1, schemaVersion: "0.9.1", a2ui_operations: [
      { version: "v0.9", createSurface: { surfaceId: T, catalogId: A2UI_CATALOG } },
      { version: "v0.9", updateComponents: { surfaceId: T, components: [{ id: "root", component: "Text", text: { path: "/title" } }] } },
      { version: "v0.9", updateDataModel: { surfaceId: T, path: "/", value: { title: "Original" } } },
    ],
  };
  const updated = { ...surface, revision: 2, mutationToolCallId: "update", summary: "Updated summary.", a2ui_operations: [
    ...surface.a2ui_operations, { version: "v0.9", updateDataModel: { surfaceId: T, path: "/title", value: "Updated" } },
  ] };
  const closed = { ...updated, revision: 3, mutationToolCallId: "close", closed: true, a2ui_operations: [
    { version: "v0.9", deleteSurface: { surfaceId: T } },
  ] };
  const snapshot = (content: unknown) => ({ activityType: A2UI_ACTIVITY, messageId: T, content, replace: true });
  const rows = log([
    ["TOOL_CALL_START", { toolCallName: "ui_show", parentMessageId: "original", toolCallId: "show" }],
    ["ACTIVITY_SNAPSHOT", snapshot(surface)],
    ["TOOL_CALL_START", { toolCallName: "ui_update", parentMessageId: "later", toolCallId: "update" }, R2],
    ["ACTIVITY_SNAPSHOT", snapshot(updated), R2],
    ["TOOL_CALL_START", { toolCallName: "ui_close", parentMessageId: "later", toolCallId: "close" }, R2],
    ["ACTIVITY_SNAPSHOT", snapshot(closed), R2],
    ["ACTIVITY_SNAPSHOT", snapshot(updated), R2],
  ]);
  expect(projectMessages(rows.slice(0, 4)).find(({ id }) => id === "original")?.surfaces).toEqual([updated]);
  expect(projectMessages(rows).map(({ id, surfaces }) => ({ id, surfaces }))).toEqual([
    { id: "original", surfaces: [closed] }, { id: "later", surfaces: undefined },
  ]);
});

/** The AG-UI log of one completed run, as the executor writes it. */
function agUiRun(input: {
  runId: string;
  user: { id: string; text: string; parentId: string | null } | null;
  assistant: { id: string; deltas: string[]; parentId: string | null };
}): Array<[string, unknown, string]> {
  const { runId, user, assistant } = input;
  return [
    [
      "RUN_STARTED",
      {
        type: "RUN_STARTED",
        threadId: T,
        runId,
        input: {
          threadId: T,
          runId,
          messages: user ? [{ id: user.id, role: "user", content: user.text }] : [],
        },
      },
      runId,
    ],
    ...(user
      ? [["ownbot.message.linked", { type: "ownbot.message.linked", messageId: user.id, parentId: user.parentId }, runId] as [string, unknown, string]]
      : []),
    ["TEXT_MESSAGE_START", { type: "TEXT_MESSAGE_START", messageId: assistant.id, role: "assistant" }, runId],
    [
      "ownbot.message.linked",
      { type: "ownbot.message.linked", messageId: assistant.id, parentId: assistant.parentId },
      runId,
    ],
    ...assistant.deltas.map(
      (delta) =>
        ["TEXT_MESSAGE_CONTENT", { type: "TEXT_MESSAGE_CONTENT", messageId: assistant.id, delta }, runId] as [
          string,
          unknown,
          string,
        ],
    ),
    ["TEXT_MESSAGE_END", { type: "TEXT_MESSAGE_END", messageId: assistant.id }, runId],
    ["RUN_FINISHED", { type: "RUN_FINISHED", threadId: T, runId, outcome: { type: "success" } }, runId],
  ];
}

describe("projectMessages — legacy log (lower.dot)", () => {
  test("thread.progress without thread.message.created opens the assistant message", () => {
    const events = log([
      ["run.started", { threadId: T, runId: R }],
      ["thread.progress", { threadId: T, runId: R, messageId: "m1", delta: "Hel" }],
      ["thread.progress", { threadId: T, runId: R, messageId: "m1", delta: "lo" }],
      ["run.completed", { threadId: T, runId: R }],
    ]);

    expect(projectMessages(events)).toEqual([
      { id: "m1", role: "assistant", text: "Hello", runId: R, parentId: null, createdAt: at(2) },
    ]);
  });

  test("thread.message.created then thread.progress", () => {
    const events = log([
      ["run.started", { threadId: T, runId: R }],
      ["thread.message.created", { threadId: T, runId: R, messageId: "m1", role: "assistant" }],
      ["thread.progress", { threadId: T, runId: R, messageId: "m1", delta: "Echo: " }],
      ["thread.progress", { threadId: T, runId: R, messageId: "m1", delta: "hi" }],
      ["run.completed", { threadId: T, runId: R }],
    ]);

    expect(projectMessages(events)).toEqual([
      { id: "m1", role: "assistant", text: "Echo: hi", runId: R, parentId: null, createdAt: at(2) },
    ]);
  });

  test("cancelled before the first token: no message", () => {
    const events = log([
      ["run.started", { threadId: T, runId: R }],
      ["run.cancelled", { threadId: T, runId: R, message: "cancelled by user" }],
    ]);
    expect(projectMessages(events)).toEqual([]);
  });

  test("failed through the fallback (no terminal event): the partial message is kept", () => {
    const events = log([
      ["run.started", { threadId: T, runId: R }],
      ["thread.message.created", { threadId: T, runId: R, messageId: "m1", role: "assistant" }],
      ["thread.progress", { threadId: T, runId: R, messageId: "m1", delta: "part" }],
    ]);
    expect(projectMessages(events).map((message) => [message.id, message.text])).toEqual([["m1", "part"]]);
  });
});

describe("projectMessages — AG-UI log", () => {
  test("completed run: user message from RUN_STARTED.input, assistant from the text frames, parents from links", () => {
    const events = log(
      agUiRun({
        runId: R,
        user: { id: "u1", text: "hello", parentId: null },
        assistant: { id: "a1", deltas: ["Hel", "lo"], parentId: "u1" },
      }),
    );

    expect(projectMessages(events)).toEqual([
      { id: "u1", role: "user", text: "hello", runId: null, parentId: null, createdAt: at(1) },
      { id: "a1", role: "assistant", text: "Hello", runId: R, parentId: "u1", createdAt: at(3) },
    ]);
  });

  test("cancelled run: the partial reply stays; a run cancelled before a token has only its user message", () => {
    const partial = log([
      ...agUiRun({
        runId: R,
        user: { id: "u1", text: "hi", parentId: null },
        assistant: { id: "a1", deltas: ["par"], parentId: "u1" },
      }).slice(0, -1),
      ["RUN_ERROR", { type: "RUN_ERROR", message: "cancelled by user", code: "cancelled" }],
    ]);
    expect(projectMessages(partial).map((message) => [message.id, message.text])).toEqual([
      ["u1", "hi"],
      ["a1", "par"],
    ]);

    const beforeToken = log([
      agUiRun({ runId: R, user: { id: "u1", text: "hi", parentId: null }, assistant: { id: "x", deltas: [], parentId: null } })[0]!,
      ["ownbot.message.linked", { type: "ownbot.message.linked", messageId: "u1", parentId: null }],
      ["RUN_ERROR", { type: "RUN_ERROR", message: "cancelled by user", code: "cancelled" }],
    ]);
    expect(projectMessages(beforeToken).map((message) => message.id)).toEqual(["u1"]);
  });

  test("user content given as input parts keeps only the text parts", () => {
    const events = log([
      [
        "RUN_STARTED",
        {
          type: "RUN_STARTED",
          threadId: T,
          runId: R,
          input: {
            threadId: T,
            runId: R,
            messages: [
              {
                id: "u1",
                role: "user",
                content: [
                  { type: "text", text: "look " },
                  { type: "image", source: { type: "url", value: "https://example.com/x.png" } },
                  { type: "text", text: "here" },
                ],
              },
            ],
          },
        },
      ],
    ]);
    expect(projectMessages(events)[0]?.text).toBe("look here");
  });

  test("TEXT_MESSAGE_CHUNK: an id opens a message, chunks without an id continue it, a new id starts another", () => {
    const events = log([
      ["TEXT_MESSAGE_CHUNK", { type: "TEXT_MESSAGE_CHUNK", messageId: "c1", delta: "Hel" }],
      ["TEXT_MESSAGE_CHUNK", { type: "TEXT_MESSAGE_CHUNK", delta: "lo" }],
      ["TEXT_MESSAGE_CHUNK", { type: "TEXT_MESSAGE_CHUNK", messageId: "c1", delta: "!" }],
      ["TEXT_MESSAGE_CHUNK", { type: "TEXT_MESSAGE_CHUNK", messageId: "c2", role: "assistant", delta: "Bye" }],
      ["TEXT_MESSAGE_CHUNK", { type: "TEXT_MESSAGE_CHUNK", messageId: "s1", subagentRunId: "sub", delta: "sub" }],
      ["TEXT_MESSAGE_CHUNK", { type: "TEXT_MESSAGE_CHUNK", delta: "." }],
      ["RUN_FINISHED", { type: "RUN_FINISHED", threadId: T, runId: R }],
      // The run's end closed every lane: an id-less chunk now has nothing to continue.
      ["TEXT_MESSAGE_CHUNK", { type: "TEXT_MESSAGE_CHUNK", delta: "lost" }],
    ]);

    expect(projectMessages(events)).toEqual([
      { id: "c1", role: "assistant", text: "Hello!", runId: R, parentId: null, createdAt: at(1) },
      { id: "c2", role: "assistant", text: "Bye.", runId: R, parentId: null, createdAt: at(4) },
      {
        id: "s1",
        role: "assistant",
        text: "sub",
        runId: R,
        parentId: null,
        subagentRunId: "sub",
        createdAt: at(5),
      },
    ]);
  });

  test("MESSAGES_SNAPSHOT replaces the messages it names and adds the others, keeping their parents", () => {
    const events = log([
      ...agUiRun({
        runId: R,
        user: { id: "u1", text: "hi", parentId: null },
        assistant: { id: "a1", deltas: ["draft"], parentId: "u1" },
      }),
      [
        "MESSAGES_SNAPSHOT",
        {
          type: "MESSAGES_SNAPSHOT",
          messages: [
            { id: "a1", role: "assistant", content: "final" },
            { id: "t1", role: "tool", content: "42", toolCallId: "call-1" },
            { id: "r1", role: "reasoning", content: "not projected" },
          ],
        },
      ],
    ]);

    expect(projectMessages(events)).toEqual([
      { id: "u1", role: "user", text: "hi", runId: null, parentId: null, createdAt: at(1) },
      { id: "a1", role: "assistant", text: "final", runId: R, parentId: "u1", createdAt: at(3) },
      {
        id: "t1",
        role: "tool",
        text: "",
        toolCallId: "call-1",
        toolContent: "42",
        runId: R,
        parentId: null,
        createdAt: at(8),
      },
    ]);
  });

  test("a replayed user id in RUN_STARTED.input does not reopen or rewrite the message", () => {
    const events = log([
      ...agUiRun({
        runId: R,
        user: { id: "u1", text: "original", parentId: null },
        assistant: { id: "a1", deltas: ["one"], parentId: "u1" },
      }),
      [
        "RUN_STARTED",
        {
          type: "RUN_STARTED",
          threadId: T,
          runId: R2,
          input: { threadId: T, runId: R2, messages: [{ id: "u1", role: "user", content: "rewritten" }] },
        },
        R2,
      ],
    ]);
    expect(projectMessages(events).map((message) => [message.id, message.text])).toEqual([
      ["u1", "original"],
      ["a1", "one"],
    ]);
  });
});

test("a thread whose log is legacy first, then AG-UI (seq continuous)", () => {
  const legacy = log([
    ["run.started", { threadId: T, runId: R }, R],
    ["thread.progress", { threadId: T, runId: R, messageId: "old-a", delta: "old reply" }, R],
    ["run.completed", { threadId: T, runId: R }, R],
  ]);
  const agUi = log(
    agUiRun({
      runId: R2,
      user: { id: "u2", text: "new question", parentId: "old-a" },
      assistant: { id: "a2", deltas: ["new ", "reply"], parentId: "u2" },
    }),
    legacy.length + 1,
  );

  expect(projectMessages([...legacy, ...agUi])).toEqual([
    { id: "old-a", role: "assistant", text: "old reply", runId: R, parentId: null, createdAt: at(2) },
    { id: "u2", role: "user", text: "new question", runId: null, parentId: "old-a", createdAt: at(4) },
    { id: "a2", role: "assistant", text: "new reply", runId: R2, parentId: "u2", createdAt: at(6) },
  ]);
});

describe("projectMessages — tool calls", () => {
  const start = (toolCallId: string, name: string, parentMessageId?: string): [string, unknown] => [
    "TOOL_CALL_START",
    {
      type: "TOOL_CALL_START",
      toolCallId,
      toolCallName: name,
      ...(parentMessageId !== undefined ? { parentMessageId } : {}),
    },
  ];
  const args = (toolCallId: string, delta: string): [string, unknown] => [
    "TOOL_CALL_ARGS",
    { type: "TOOL_CALL_ARGS", toolCallId, delta },
  ];
  const end = (toolCallId: string): [string, unknown] => ["TOOL_CALL_END", { type: "TOOL_CALL_END", toolCallId }];
  const result = (messageId: string, toolCallId: string, content: string, metadata?: unknown): [string, unknown] => [
    "TOOL_CALL_RESULT",
    {
      type: "TOOL_CALL_RESULT",
      messageId,
      toolCallId,
      content,
      role: "tool",
      ...(metadata !== undefined ? { metadata } : {}),
    },
  ];
  const link = (messageId: string, parentId: string | null): [string, unknown] => [
    "ownbot.message.linked",
    { type: "ownbot.message.linked", messageId, parentId },
  ];
  const text = (messageId: string, delta: string): Array<[string, unknown]> => [
    ["TEXT_MESSAGE_START", { type: "TEXT_MESSAGE_START", messageId, role: "assistant" }],
    ["TEXT_MESSAGE_CONTENT", { type: "TEXT_MESSAGE_CONTENT", messageId, delta }],
  ];
  const call = (id: string, name: string, argumentsText: string) => ({
    id,
    type: "function",
    function: { name, arguments: argumentsText },
  });
  const userTurn: Array<[string, unknown]> = [
    [
      "RUN_STARTED",
      {
        type: "RUN_STARTED",
        threadId: T,
        runId: R,
        input: { threadId: T, runId: R, messages: [{ id: "u1", role: "user", content: "what time is it?" }] },
      },
    ],
    link("u1", null),
  ];

  test("START/ARGS/END/RESULT: the call joins the step's message, the result is a tool message", () => {
    const events = log([
      ...userTurn,
      ...text("a1", "Let me check."),
      link("a1", "u1"),
      start("tc1", "get_current_time", "a1"),
      args("tc1", '{"timeZone":"UTC"}'),
      end("tc1"),
      ["TEXT_MESSAGE_END", { type: "TEXT_MESSAGE_END", messageId: "a1" }],
      result("t1", "tc1", '{"iso":"2026-10-16T12:00:00.000Z","timeZone":"UTC"}'),
      link("t1", "a1"),
      ...text("a2", "It is noon."),
      link("a2", "t1"),
      ["TEXT_MESSAGE_END", { type: "TEXT_MESSAGE_END", messageId: "a2" }],
      ["RUN_FINISHED", { type: "RUN_FINISHED", threadId: T, runId: R, outcome: { type: "success" } }],
    ]);

    expect(projectMessages(events)).toEqual([
      { id: "u1", role: "user", text: "what time is it?", runId: null, parentId: null, createdAt: at(1) },
      {
        id: "a1",
        role: "assistant",
        text: "Let me check.",
        toolCalls: [call("tc1", "get_current_time", '{"timeZone":"UTC"}')],
        runId: R,
        parentId: "u1",
        createdAt: at(3),
      },
      {
        id: "t1",
        role: "tool",
        text: "",
        toolCallId: "tc1",
        toolContent: '{"iso":"2026-10-16T12:00:00.000Z","timeZone":"UTC"}',
        runId: R,
        parentId: "a1",
        createdAt: at(10),
      },
      { id: "a2", role: "assistant", text: "It is noon.", runId: R, parentId: "t1", createdAt: at(12) },
    ]);
  });

  test("a tool call without text opens its parent message; no parent means the tool call id", () => {
    const events = log([
      ...userTurn,
      start("tc1", "rename_thread", "a1"),
      link("a1", "u1"),
      args("tc1", '{"title":"Trip"}'),
      end("tc1"),
      start("tc2", "get_current_time"),
      end("tc2"),
    ]);

    expect(projectMessages(events)).toEqual([
      { id: "u1", role: "user", text: "what time is it?", runId: null, parentId: null, createdAt: at(1) },
      {
        id: "a1",
        role: "assistant",
        text: "",
        toolCalls: [call("tc1", "rename_thread", '{"title":"Trip"}')],
        runId: R,
        parentId: "u1",
        createdAt: at(3),
      },
      {
        id: "tc2",
        role: "assistant",
        text: "",
        toolCalls: [call("tc2", "get_current_time", "")],
        runId: R,
        parentId: null,
        createdAt: at(7),
      },
    ]);
  });

  test("several steps: two calls in one step, results in order, then a second step's call", () => {
    const events = log([
      ...userTurn,
      start("tc1", "get_current_time", "a1"),
      link("a1", "u1"),
      start("tc2", "rename_thread", "a1"),
      args("tc1", "{}"),
      args("tc2", '{"title":"Plans"}'),
      end("tc1"),
      end("tc2"),
      result("t1", "tc1", "noon"),
      link("t1", "a1"),
      result("t2", "tc2", "renamed"),
      link("t2", "t1"),
      start("tc3", "get_current_time", "a2"),
      link("a2", "t2"),
      args("tc3", '{"timeZone":"Asia/Ho_Chi_Minh"}'),
      end("tc3"),
      result("t3", "tc3", "19:00"),
      link("t3", "a2"),
      ...text("a3", "Done."),
      link("a3", "t3"),
    ]);

    const projected = projectMessages(events);
    expect(projected.map((message) => [message.id, message.role, message.parentId])).toEqual([
      ["u1", "user", null],
      ["a1", "assistant", "u1"],
      ["t1", "tool", "a1"],
      ["t2", "tool", "t1"],
      ["a2", "assistant", "t2"],
      ["t3", "tool", "a2"],
      ["a3", "assistant", "t3"],
    ]);
    expect(projected[1]?.toolCalls).toEqual([
      call("tc1", "get_current_time", "{}"),
      call("tc2", "rename_thread", '{"title":"Plans"}'),
    ]);
    expect(projected[4]?.toolCalls).toEqual([call("tc3", "get_current_time", '{"timeZone":"Asia/Ho_Chi_Minh"}')]);
    expect(projected.filter((message) => message.role === "tool").map((message) => [message.toolCallId, message.toolContent])).toEqual([
      ["tc1", "noon"],
      ["tc2", "renamed"],
      ["tc3", "19:00"],
    ]);
  });

  test("chunked arguments are appended in log order, per call, including empty deltas", () => {
    const events = log([
      start("tc1", "rename_thread", "a1"),
      start("tc2", "rename_thread", "a1"),
      args("tc1", '{"ti'),
      args("tc2", '{"title":'),
      args("tc1", ""),
      args("tc1", 'tle":"Chuyến đi '),
      args("tc2", '"日本"}'),
      args("tc1", 'Đà Lạt"}'),
      args("unknown", "ignored"),
      end("tc1"),
      end("tc2"),
    ]);

    expect(projectMessages(events)[0]?.toolCalls).toEqual([
      call("tc1", "rename_thread", '{"title":"Chuyến đi Đà Lạt"}'),
      call("tc2", "rename_thread", '{"title":"日本"}'),
    ]);
  });

  test("as the @ag-ui/client reducer: a replayed start adds nothing, a parent that is not an assistant is not used", () => {
    const events = log([
      ...userTurn,
      start("tc1", "get_current_time", "a1"),
      args("tc1", "{}"),
      start("tc1", "get_current_time", "a1"),
      start("tc2", "get_current_time", "u1"),
    ]);

    const projected = projectMessages(events);
    expect(projected.map((message) => [message.id, message.role])).toEqual([
      ["u1", "user"],
      ["a1", "assistant"],
      ["tc2", "assistant"],
    ]);
    expect(projected[1]?.toolCalls).toEqual([call("tc1", "get_current_time", "{}")]);
    expect(projected[0]?.toolCalls).toBeUndefined();
  });

  test("a result's error comes from metadata.ownbot.error; a replayed result id is not reopened", () => {
    const events = log([
      start("tc1", "rename_thread", "a1"),
      end("tc1"),
      result("t1", "tc1", "The user rejected this action.", { ownbot: { error: "rejected" } }),
      result("t1", "tc1", "rewritten"),
      result("t2", "tc2", "plain", { ownbot: { error: 42 }, other: "x" }),
    ]);

    const [, rejected, plain] = projectMessages(events);
    expect(rejected).toMatchObject({
      id: "t1",
      text: "",
      toolCallId: "tc1",
      toolContent: "The user rejected this action.",
      toolError: "rejected",
    });
    expect(plain).toMatchObject({ id: "t2", toolCallId: "tc2", toolContent: "plain" });
    expect(plain).not.toHaveProperty("toolError");
  });

  test("a snapshot replaces the tool fields of the messages it names", () => {
    const events = log([
      start("tc1", "get_current_time", "a1"),
      args("tc1", "{}"),
      result("t1", "tc1", "draft", { ownbot: { error: "truncated" } }),
      [
        "MESSAGES_SNAPSHOT",
        {
          type: "MESSAGES_SNAPSHOT",
          messages: [
            { id: "a1", role: "assistant", content: "now", toolCalls: [call("tc9", "get_current_time", "{}")] },
            { id: "t1", role: "tool", content: "final", toolCallId: "tc9" },
          ],
        },
      ],
      args("tc1", "lost"),
      args("tc9", " more"),
    ]);

    const [assistant, tool] = projectMessages(events);
    expect(assistant).toMatchObject({ text: "now", toolCalls: [call("tc9", "get_current_time", "{} more")] });
    expect(tool).toEqual({
      id: "t1",
      role: "tool",
      text: "",
      toolCallId: "tc9",
      toolContent: "final",
      runId: R,
      parentId: null,
      createdAt: at(3),
    });
  });
});

describe("touchedMessageContents", () => {
  const frame = (type: string, fields: Record<string, unknown>): [string, unknown] => [type, { type, ...fields }];
  const run = log([
    [
      "RUN_STARTED",
      { type: "RUN_STARTED", threadId: T, runId: R, input: { threadId: T, runId: R, messages: [{ id: "u1", role: "user", content: "hỏi" }] } },
    ],
    frame("TEXT_MESSAGE_START", { messageId: "a1", role: "assistant" }),
    frame("TEXT_MESSAGE_CONTENT", { messageId: "a1", delta: "Đây " }),
    frame("TOOL_CALL_START", { toolCallId: "tc1", toolCallName: "search", parentMessageId: "a1" }),
    frame("TOOL_CALL_ARGS", { toolCallId: "tc1", delta: '{"q":"日本"}' }),
    frame("TOOL_CALL_END", { toolCallId: "tc1" }),
    frame("TOOL_CALL_RESULT", { messageId: "t1", toolCallId: "tc1", content: "42", role: "tool" }),
    frame("TEXT_MESSAGE_START", { messageId: "a2", role: "assistant" }),
    frame("TEXT_MESSAGE_CONTENT", { messageId: "a2", delta: "xong 😀" }),
  ]);
  const rows = (...seqs: number[]) => run.filter((event) => seqs.includes(event.seq));

  test("incremental checkpoints write the same message contents as full replay", () => {
    for (let size = 1; size <= run.length; size++) {
      const prepare = createRunMessageProjection();
      for (let start = 0; start < run.length; start += size) {
        const written = run.slice(start, start + size);
        const { projectSinceSeq, project } = prepare(run[start - 1]?.seq ?? 0);
        expect(projectSinceSeq).toBe(start);
        expect(project(written, written)).toEqual(touchedMessageContents(run.slice(0, start + size), written));
      }
    }
  });

  test("a retry rebuilds the projection after a speculative checkpoint rolls back", () => {
    const prepare = createRunMessageProjection();
    const prefix = run.slice(0, 3);
    prepare(0).project(prefix, prefix);
    const speculative = [{ ...prefix[2]!, seq: 4, payload: { messageId: "a1", delta: "discarded" } }];
    expect(prepare(3).project(speculative, speculative)).toEqual([{ id: "a1", content: { text: "Đây discarded" } }]);

    const retry = prepare(3);
    expect(retry.projectSinceSeq).toBe(0);
    const accepted = [{ ...speculative[0]!, payload: { messageId: "a1", delta: "accepted" } }];
    expect(retry.project([...prefix, ...accepted], accepted)).toEqual([{ id: "a1", content: { text: "Đây accepted" } }]);
    expect(prepare(4).projectSinceSeq).toBe(4);
  });

  test("a MESSAGES_SNAPSHOT touches every message it names (never a user message)", () => {
    const snapshot = log(
      [
        frame("MESSAGES_SNAPSHOT", {
          messages: [
            { id: "u1", role: "user", content: "changed" },
            { id: "a1", role: "assistant", content: "Đây là", toolCalls: [{ id: "tc1", type: "function", function: { name: "search", arguments: "{}" } }] },
            { id: "a3", role: "assistant", content: "mới" },
          ],
        }),
      ],
      run.length + 1,
    );
    expect(touchedMessageContents([...run, ...snapshot], snapshot)).toEqual([
      { id: "a1", content: { text: "Đây là", toolCalls: [{ id: "tc1", type: "function", function: { name: "search", arguments: "{}" } }] } },
      { id: "a3", content: { text: "mới" } },
    ]);
  });

  test("the messages a write names, with their content as a messages row holds it", () => {
    expect(touchedMessageContents(run, rows(9))).toEqual([{ id: "a2", content: { text: "xong 😀" } }]);
    expect(touchedMessageContents(run, rows(7)).map((message) => message.id)).toEqual(["a1", "t1"]);
    expect(touchedMessageContents(run, rows(7))[1]).toEqual({ id: "t1", content: { toolCallId: "tc1", content: "42" } });
  });

  test("a tool call id touches the message holding the call", () => {
    expect(touchedMessageContents(run, rows(5))).toEqual([
      {
        id: "a1",
        content: {
          text: "Đây ",
          toolCalls: [{ id: "tc1", type: "function", function: { name: "search", arguments: '{"q":"日本"}' } }],
        },
      },
    ]);
  });

  test("never the run's user messages, and nothing for rows naming no message", () => {
    expect(touchedMessageContents(run, rows(1))).toEqual([]);
    expect(touchedMessageContents(run, [{ ...run[0]!, payload: { type: "ownbot.message.linked", messageId: "u1", parentId: null } }])).toEqual([]);
  });
});

describe("subagent messages and their parent tool calls", () => {
  const frame = (type: string, fields: Record<string, unknown>): [string, unknown] => [type, { type, ...fields }];
  const events = log([
    frame("TOOL_CALL_START", { toolCallId: "task-1", toolCallName: "task", parentMessageId: "a1" }),
    frame("TOOL_CALL_START", { toolCallId: "task-2", toolCallName: "task", parentMessageId: "a1" }),
    frame("SUBAGENT_STARTED", { subagentRunId: "s1", name: "researcher", parentToolCallId: "task-1" }),
    frame("SUBAGENT_STARTED", { subagentRunId: "s2", name: "writer", parentToolCallId: "task-2" }),
    // Nested in s1, under s1's own task call.
    frame("TOOL_CALL_START", { toolCallId: "task-3", toolCallName: "task", parentMessageId: "s1-ai", subagentRunId: "s1" }),
    frame("SUBAGENT_STARTED", { subagentRunId: "s3", name: "helper", description: "Review the sources", parentToolCallId: "task-3", parentSubagentRunId: "s1" }),
    // No parent call: not listed anywhere.
    frame("SUBAGENT_STARTED", { subagentRunId: "s4", name: "loose" }),
    frame("TEXT_MESSAGE_START", { messageId: "s1-text", role: "assistant", subagentRunId: "s1" }),
    frame("TEXT_MESSAGE_START", { messageId: "s2-text", role: "assistant", subagentRunId: "s2" }),
    frame("TEXT_MESSAGE_CONTENT", { messageId: "s1-text", delta: "one ", subagentRunId: "s1" }),
    frame("TEXT_MESSAGE_CONTENT", { messageId: "s2-text", delta: "two ", subagentRunId: "s2" }),
    frame("TEXT_MESSAGE_CONTENT", { messageId: "s1-text", delta: "one", subagentRunId: "s1" }),
    frame("TOOL_CALL_RESULT", { messageId: "s3-result", toolCallId: "task-3", content: "x", subagentRunId: "s1" }),
    frame("SUBAGENT_FINISHED", { subagentRunId: "s3", result: "**Reviewed.**" }),
    frame("SUBAGENT_FINISHED", { subagentRunId: "s1", outcome: { type: "suspended" } }),
    frame("SUBAGENT_ERROR", { subagentRunId: "s2", message: "boom" }),
    frame("SUBAGENT_STARTED", { subagentRunId: "s1", name: "again", parentToolCallId: "task-2" }),
  ]);
  const byId = new Map(projectMessages(events).map((message) => [message.id, message]));

  test("the message holding the calls lists its subagents with how they ended; a restart changes nothing", () => {
    expect(byId.get("a1")?.subagents).toEqual([
      { subagentRunId: "s1", name: "researcher", parentToolCallId: "task-1", status: "suspended" },
      { subagentRunId: "s2", name: "writer", parentToolCallId: "task-2", status: "failed" },
    ]);
    expect(byId.get("s1-ai")).toMatchObject({
      subagentRunId: "s1",
      subagents: [{ subagentRunId: "s3", name: "helper", description: "Review the sources", result: "**Reviewed.**", parentToolCallId: "task-3", parentSubagentRunId: "s1", status: "completed" }],
    });
  });

  test("messages written inside a subagent keep its id; interleaved lanes do not mix", () => {
    expect(byId.get("s1-text")).toMatchObject({ text: "one one", subagentRunId: "s1" });
    expect(byId.get("s2-text")).toMatchObject({ text: "two ", subagentRunId: "s2" });
    expect(byId.get("s3-result")).toMatchObject({ role: "tool", subagentRunId: "s1" });
    expect(byId.get("a1")?.subagentRunId).toBeUndefined();
  });

  test("content round trip; malformed listings are dropped", () => {
    for (const message of byId.values()) {
      const content = toMessageContent(message.role, message);
      const read = readMessageContent(content);
      expect(read.subagentRunId).toBe(message.subagentRunId);
      expect(read.subagents).toEqual(message.subagents);
      expect(isSubagentMessage({ content })).toBe(message.subagentRunId !== undefined);
    }
    expect(
      readMessageContent({
        text: "",
        subagent: { runId: 7 },
        subagents: [
          { subagentRunId: "s", name: "n", parentToolCallId: "p", status: "done" },
          { subagentRunId: "s", name: "n", parentToolCallId: "p", status: "running", extra: "x" },
        ],
      }),
    ).toEqual({ text: "", subagents: [{ subagentRunId: "s", name: "n", parentToolCallId: "p", status: "running" }] });
  });

  test("a SUBAGENT_* row touches the message listing that subagent", () => {
    const finished = events.filter((event) => event.type === "SUBAGENT_ERROR");
    expect(touchedMessageContents(events, finished).map((message) => message.id)).toEqual(["a1"]);
  });
});

describe("projectMessages — provider state", () => {
  const LOCAL = { kind: "local", provider: "openai-compatible", baseOrigin: "https://llm.example", model: "m" } as const;
  const state = (entityId: string, value: string, extra: Record<string, unknown> = {}) => [
    "REASONING_ENCRYPTED_VALUE",
    { type: "REASONING_ENCRYPTED_VALUE", subtype: "tool-call", entityId, encryptedValue: value, metadata: { ownbot: { source: LOCAL } }, ...extra },
  ] as [string, unknown];
  const call = (id: string): Array<[string, unknown]> => [
    ["TOOL_CALL_START", { type: "TOOL_CALL_START", toolCallId: id, toolCallName: "t", parentMessageId: "a1" }],
    ["TOOL_CALL_END", { type: "TOOL_CALL_END", toolCallId: id }],
  ];

  test("lands on the message holding the call, with its source; a later value for the call replaces it", () => {
    const events = log([...call("c1"), ...call("c2"), state("c1", "one"), state("c2", "two"), state("c1", "three")]);
    const [holder] = projectMessages(events);
    expect(holder!.providerState).toEqual([
      { target: { kind: "tool_call", toolCallId: "c2" }, source: LOCAL, value: "two" },
      { target: { kind: "tool_call", toolCallId: "c1" }, source: LOCAL, value: "three" },
    ]);
    // Written and read back the way messages.content keeps it.
    expect(readMessageContent(toMessageContent("assistant", holder!)).providerState).toEqual(holder!.providerState);
  });

  test("a tool message's own state (subtype message)", () => {
    const events = log([
      ...call("c1"),
      ["TOOL_CALL_RESULT", { type: "TOOL_CALL_RESULT", messageId: "t1", toolCallId: "c1", content: "ok", role: "tool" }],
      state("t1", "denied", { subtype: "message" }),
    ]);
    expect(projectMessages(events).find((message) => message.id === "t1")?.providerState).toEqual([
      { target: { kind: "message" }, source: LOCAL, value: "denied" },
    ]);
  });

  test.each([
    ["an unknown call", state("nope", "x")],
    ["no source", state("c1", "x", { metadata: undefined })],
    ["a malformed source", state("c1", "x", { metadata: { ownbot: { source: { kind: "local", provider: "p" } } } })],
    ["a message subtype naming an assistant message", state("a1", "x", { subtype: "message" })],
  ])("nothing is kept for %s", (_name, row) => {
    expect(projectMessages(log([...call("c1"), row])).some((message) => message.providerState)).toBe(false);
  });

  test("a provider state row touches the message holding its call", () => {
    const events = log([...call("c1"), state("c1", "v")]);
    expect(touchedMessageContents(events, events.slice(-1)).map((message) => message.id)).toEqual(["a1"]);
  });
});

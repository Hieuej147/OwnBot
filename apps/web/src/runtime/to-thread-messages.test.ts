import { fromThreadMessageLike, type ThreadMessage, type ToolCallMessagePart } from "@assistant-ui/core";
import { MessageRepository } from "@assistant-ui/core/internal";
import { fromAgUiMessages } from "@assistant-ui/react-ag-ui";
import type { WireInterrupt } from "@ownbot/contracts";
import { describe, expect, test } from "vitest";
import type { ThreadMessageRow } from "../api/threads.js";
import { toolCardState } from "../lib/chat/tool-card.js";
import { toThreadMessages } from "@ownbot/client-core";

/**
 * toThreadMessages: the server's rows as the tree a live client builds, with
 * tool results on their calls and pending approvals restored as react-ag-ui keeps them.
 */

const AT = "2026-10-19T10:00:00.000Z";
const APPROVAL_SCHEMA = {
  type: "object",
  properties: { approved: { type: "boolean" }, reason: { type: "string" } },
  required: ["approved"],
};

function row(fields: Partial<ThreadMessageRow> & Pick<ThreadMessageRow, "id" | "role">): ThreadMessageRow {
  return { parentId: null, content: "", createdAt: AT, reactions: [], ...fields };
}

const call = (id: string, name: string, args: string) => ({
  id,
  type: "function" as const,
  function: { name, arguments: args },
});

/** An approval as the server sends it (apps/server/src/agui/interrupts.ts approvalInterrupt). */
function approval(id: string, toolCallId: string, toolName = "rename_thread"): WireInterrupt {
  return {
    id,
    reason: "tool_call",
    message: `Allow the assistant to run ${toolName}?`,
    toolCallId,
    responseSchema: APPROVAL_SCHEMA,
    expiresAt: "2026-10-20T10:00:00.000Z",
    metadata: { ownbot: { kind: "approval_required", toolCallId, toolName } },
  };
}

const toolParts = (message: ThreadMessage | undefined) =>
  (message?.content ?? []).filter((part): part is ToolCallMessagePart => part.type === "tool-call");

function byId(result: ReturnType<typeof toThreadMessages>, id: string) {
  return result.messages.find((item) => item.message.id === id);
}

describe("toThreadMessages: tool results", () => {
  const rows = [
    row({ id: "u1", role: "user", content: "Mấy giờ rồi?" }),
    row({ id: "a1", role: "assistant", parentId: "u1", toolCalls: [call("c1", "get_current_time", '{"timeZone":"Asia/Ho_Chi_Minh"}')] }),
    row({ id: "t1", role: "tool", parentId: "a1", toolCallId: "c1", content: '{"iso":"2026-10-19T17:00:00+07:00"}' }),
    row({ id: "a2", role: "assistant", parentId: "t1", content: "Bây giờ là 17 giờ." }),
  ];

  test("a tool row leaves the tree: its result goes on the call, its child hangs from its parent", () => {
    const result = toThreadMessages(rows, "a2");

    expect(result.messages.map((item) => [item.message.id, item.parentId])).toEqual([
      ["u1", null],
      ["a1", "u1"],
      ["a2", "a1"],
    ]);
    expect(result.headId).toBe("a2");
    expect(toolParts(byId(result, "a1")?.message)).toEqual([
      {
        type: "tool-call",
        toolCallId: "c1",
        toolName: "get_current_time",
        args: { timeZone: "Asia/Ho_Chi_Minh" },
        argsText: '{"timeZone":"Asia/Ho_Chi_Minh"}',
        result: { iso: "2026-10-19T17:00:00+07:00" },
      },
    ]);
    // A message with only a call has no empty text part (as react-ag-ui restores it).
    expect(byId(result, "a1")?.message.content).toHaveLength(1);
    expect(byId(result, "a1")?.message.status).toEqual({ type: "complete", reason: "unknown" });
  });

  test("the restored tree imports as the active branch the server named", () => {
    const repository = new MessageRepository();
    repository.import(toThreadMessages(rows, "a2"));
    expect(repository.getMessages().map((message) => message.id)).toEqual(["u1", "a1", "a2"]);
  });

  test("a result with an error is an error; text that is not JSON stays text", () => {
    const result = toThreadMessages(
      [
        row({ id: "u1", role: "user", content: "Đổi tên" }),
        row({ id: "a1", role: "assistant", parentId: "u1", content: "Tôi sẽ đổi tên.", toolCalls: [call("c1", "rename_thread", '{"title":"Kế hoạch 🚀"}')] }),
        row({ id: "t1", role: "tool", parentId: "a1", toolCallId: "c1", content: "The user rejected this action.", error: "rejected" }),
      ],
      "t1",
    );

    expect(result.headId).toBe("a1");
    const message = byId(result, "a1")?.message;
    expect(message?.content[0]).toEqual({ type: "text", text: "Tôi sẽ đổi tên." });
    expect(toolParts(message)[0]).toMatchObject({
      result: "The user rejected this action.",
      isError: true,
      artifact: { error: "rejected" },
    });
  });

  test("a call id used again in a later run gets the result of its own run", () => {
    // Provider ids are not unique across runs: each result goes to the nearest ancestor with the call.
    const result = toThreadMessages(
      [
        row({ id: "u1", role: "user", content: "one" }),
        row({ id: "a1", role: "assistant", parentId: "u1", toolCalls: [call("call_0", "get_current_time", "{}")] }),
        row({ id: "t1", role: "tool", parentId: "a1", toolCallId: "call_0", content: '"first"' }),
        row({ id: "a2", role: "assistant", parentId: "t1", content: "ok" }),
        row({ id: "u2", role: "user", parentId: "a2", content: "two" }),
        row({ id: "a3", role: "assistant", parentId: "u2", toolCalls: [call("call_0", "get_current_time", "{}")] }),
        row({ id: "t2", role: "tool", parentId: "a3", toolCallId: "call_0", content: '"second"' }),
      ],
      "t2",
    );

    expect(toolParts(byId(result, "a1")?.message)[0]?.result).toBe("first");
    expect(toolParts(byId(result, "a3")?.message)[0]?.result).toBe("second");
    expect(result.headId).toBe("a3");
  });

  test("two results in a row both reach their calls, and the next message hangs from the assistant", () => {
    const result = toThreadMessages(
      [
        row({ id: "u1", role: "user", content: "x" }),
        row({ id: "a1", role: "assistant", parentId: "u1", toolCalls: [call("c1", "get_current_time", "{}"), call("c2", "rename_thread", '{"title":"T"}')] }),
        row({ id: "t1", role: "tool", parentId: "a1", toolCallId: "c1", content: '"one"' }),
        row({ id: "t2", role: "tool", parentId: "t1", toolCallId: "c2", content: '"two"' }),
        row({ id: "a2", role: "assistant", parentId: "t2", content: "done" }),
      ],
      "a2",
    );

    expect(toolParts(byId(result, "a1")?.message).map((part) => part.result)).toEqual(["one", "two"]);
    expect(byId(result, "a2")?.parentId).toBe("a1");
  });

  test("arguments that are not a JSON object give empty args and keep their text", () => {
    const result = toThreadMessages(
      [row({ id: "a1", role: "assistant", toolCalls: [call("c1", "get_current_time", "{not json")] })],
      "a1",
    );
    expect(toolParts(byId(result, "a1")?.message)[0]).toMatchObject({ args: {}, argsText: "{not json" });
  });
});

describe("toThreadMessages: pending approvals", () => {
  const ask = (interrupts: WireInterrupt[]) => [
    row({ id: "u1", role: "user", content: "Đổi tên thành Kế hoạch" }),
    row({
      id: "a1",
      role: "assistant",
      parentId: "u1",
      content: "Tôi sẽ đổi tên.",
      toolCalls: [call("c1", "rename_thread", '{"title":"Kế hoạch 🚀"}')],
      interrupts,
    }),
  ];

  test("a message with a pending approval requires action, holds the interrupt, and its call can be approved", () => {
    const interrupt = approval("i1", "c1");
    const message = byId(toThreadMessages(ask([interrupt]), "a1"), "a1")?.message;

    expect(message?.status).toEqual({ type: "requires-action", reason: "interrupt" });
    expect(message?.metadata.custom).toEqual({ agui: { interrupts: [interrupt] } });
    expect(toolParts(message)[0]?.approval).toEqual({ id: "i1", prompt: "Allow the assistant to run rename_thread?" });
  });

  test("a batch that mixes an approval with a question still waits, but no card can answer it", () => {
    const question: WireInterrupt = {
      id: "i2",
      reason: "input_required",
      message: "Which title?",
      metadata: { ownbot: { kind: "question" } },
    };
    const message = byId(toThreadMessages(ask([approval("i1", "c1"), question]), "a1"), "a1")?.message;

    expect(message?.status).toEqual({ type: "requires-action", reason: "interrupt" });
    expect(message?.metadata.custom).toEqual({ agui: { interrupts: [approval("i1", "c1"), question] } });
    expect(toolParts(message)[0]?.approval).toBeUndefined();
  });

  test("an approval asking for more than approved/reason, or naming a call not shown, gets no buttons", () => {
    const strict = { ...approval("i1", "c1"), responseSchema: { ...APPROVAL_SCHEMA, additionalProperties: false } };
    expect(toolParts(byId(toThreadMessages(ask([strict]), "a1"), "a1")?.message)[0]?.approval).toBeUndefined();

    const elsewhere = approval("i1", "c_other");
    const message = byId(toThreadMessages(ask([elsewhere]), "a1"), "a1")?.message;
    expect(toolParts(message)[0]?.approval).toBeUndefined();
    expect(message?.status).toEqual({ type: "requires-action", reason: "interrupt" });
  });

  test("an approval that ran out is settled as expired: no buttons, the message is complete, the card reads Expired", () => {
    const rows = ask([]).map((entry) =>
      entry.id === "a1" ? { ...entry, expiredInterrupts: [{ id: "i1", toolCallId: "c1" }] } : entry,
    );
    const message = byId(toThreadMessages(rows, "a1"), "a1")?.message;

    expect(message?.status).toEqual({ type: "complete", reason: "unknown" });
    expect(message?.metadata.custom).toEqual({});
    const part = toolParts(message)[0]!;
    expect(part.approval).toEqual({ id: "i1", resolution: "expired" });
    expect(toolCardState({ ...part, status: { type: "complete" }, now: Date.parse(AT) })).toBe("expired");
  });

  test("an expired approval on one call leaves the other calls of the message alone", () => {
    const rows = ask([]).map((entry) =>
      entry.id === "a1"
        ? {
            ...entry,
            toolCalls: [...(entry.toolCalls ?? []), call("c2", "get_current_time", "{}")],
            expiredInterrupts: [{ id: "i1", toolCallId: "c1" }],
          }
        : entry,
    );
    const [first, second] = toolParts(byId(toThreadMessages(rows, "a1"), "a1")?.message);
    expect(first?.approval).toEqual({ id: "i1", resolution: "expired" });
    expect(second?.approval).toBeUndefined();
  });

  test("without interrupts the message is complete and carries none", () => {
    const message = byId(toThreadMessages(ask([]), "a1"), "a1")?.message;
    expect(message?.status).toEqual({ type: "complete", reason: "unknown" });
    expect(message?.metadata.custom).toEqual({});
    expect(toolParts(message)[0]?.approval).toBeUndefined();
  });
});

describe("toThreadMessages agrees with react-ag-ui's fromAgUiMessages", () => {
  /** The rows of one assistant turn as AG-UI messages, the way react-ag-ui restores a snapshot. */
  function asAgUi(rows: ThreadMessageRow[]) {
    return rows.map((entry) =>
      entry.role === "tool"
        ? { id: entry.id, role: "tool", toolCallId: entry.toolCallId, content: entry.content, ...(entry.error !== undefined ? { error: entry.error } : {}) }
        : {
            id: entry.id,
            role: entry.role,
            content: entry.content,
            ...(entry.toolCalls ? { toolCalls: entry.toolCalls } : {}),
            ...(entry.interrupts ? { metadata: { custom: { agui: { interrupts: entry.interrupts } } } } : {}),
          },
    );
  }

  const fields = (part: ToolCallMessagePart) => ({
    toolCallId: part.toolCallId,
    toolName: part.toolName,
    // As JSON: core marks args parsed from broken text with a symbol, which no request carries.
    args: JSON.parse(JSON.stringify(part.args)),
    argsText: part.argsText,
    result: part.result,
    isError: part.isError,
    approval: part.approval,
  });

  const cases: Array<[string, ThreadMessageRow[]]> = [
    [
      "results, an error and unparsable arguments",
      [
        row({ id: "u1", role: "user", content: "Đổi tên và cho biết giờ" }),
        row({
          id: "a1",
          role: "assistant",
          parentId: "u1",
          content: "Được.",
          toolCalls: [
            call("c1", "get_current_time", '{"timeZone":"Europe/Berlin"}'),
            call("c2", "rename_thread", '{"title":"Plan 📅"}'),
            call("c3", "rename_thread", "{broken"),
          ],
        }),
        row({ id: "t1", role: "tool", parentId: "a1", toolCallId: "c1", content: '{"iso":"2026-10-19T12:00:00+02:00","timeZone":"Europe/Berlin"}' }),
        row({ id: "t2", role: "tool", parentId: "t1", toolCallId: "c2", content: "The user cancelled this action.", error: "cancelled" }),
        row({ id: "t3", role: "tool", parentId: "t2", toolCallId: "c3", content: "invalid arguments", error: "invalid_arguments" }),
      ],
    ],
    [
      "a pending approval",
      [
        row({ id: "u1", role: "user", content: "Rename it" }),
        row({
          id: "a1",
          role: "assistant",
          parentId: "u1",
          toolCalls: [call("c1", "rename_thread", '{"title":"Q4"}')],
          interrupts: [approval("i1", "c1")],
        }),
      ],
    ],
    [
      "two approvals in one batch",
      [
        row({ id: "u1", role: "user", content: "Rename twice" }),
        row({
          id: "a1",
          role: "assistant",
          parentId: "u1",
          toolCalls: [call("c1", "rename_thread", '{"title":"A"}'), call("c2", "rename_thread", '{"title":"B"}')],
          interrupts: [approval("i1", "c1"), approval("i2", "c2")],
        }),
      ],
    ],
  ];

  test.each(cases)("%s", (_name, rows) => {
    const ours = byId(toThreadMessages(rows, rows.at(-1)!.id), "a1")!.message;
    // The runtime turns what fromAgUiMessages gives into a ThreadMessage with fromThreadMessageLike.
    const like = fromAgUiMessages(asAgUi(rows)).find((message) => message.id === "a1")!;
    const theirs = fromThreadMessageLike(like, "a1", { type: "complete", reason: "unknown" });

    expect(toolParts(ours).map((part) => fields(part))).toEqual(toolParts(theirs).map((part) => fields(part)));
    expect(ours.content.filter((part) => part.type === "text")).toEqual(
      theirs.content.filter((part) => part.type === "text"),
    );
    expect((ours.metadata.custom as { agui?: unknown }).agui).toEqual((theirs.metadata.custom as { agui?: unknown }).agui);
  });
});

describe("toThreadMessages: subagents nest under the call that started them", () => {
  const SUB = "tools:sub-1";
  const subagent = (status: "running" | "completed" | "suspended" | "failed" = "completed") => ({
    subagentRunId: SUB,
    name: "researcher",
    parentToolCallId: "task-1",
    status,
  });
  /** The rows the server stores for the recorded langgraph-subagent stream (each parent the run's previous row). */
  const rows = (status?: Parameters<typeof subagent>[0], extra: Partial<ThreadMessageRow> = {}) => [
    row({ id: "u1", role: "user", content: "Tìm giá vé" }),
    row({ id: "a1", role: "assistant", parentId: "u1", toolCalls: [call("task-1", "task", '{"subagent_type":"researcher"}')], subagents: [subagent(status)] }),
    row({ id: "s-a1", role: "assistant", parentId: "a1", subagentRunId: SUB, toolCalls: [call("s-call-1", "search", '{"q":"vé"}')], ...extra }),
    row({ id: "s-call-1", role: "tool", parentId: "s-a1", subagentRunId: SUB, toolCallId: "s-call-1", content: "[1200000]" }),
    row({ id: "s-a2", role: "assistant", parentId: "s-call-1", subagentRunId: SUB, content: "Rẻ nhất" }),
    row({ id: "task-1", role: "tool", parentId: "s-a2", toolCallId: "task-1", content: "Rẻ nhất 1.200.000đ" }),
    row({ id: "a2", role: "assistant", parentId: "task-1", content: "Vé rẻ nhất 1,2 triệu." }),
  ];

  test("the subagent's rows become one nested message on the task call; the tree skips them", () => {
    const result = toThreadMessages(rows(), "a2");
    expect(result.messages.map((item) => [item.message.id, item.parentId])).toEqual([
      ["u1", null],
      ["a1", "u1"],
      ["a2", "a1"],
    ]);
    const [task] = toolParts(byId(result, "a1")?.message);
    expect(task).toMatchObject({ toolCallId: "task-1", result: "Rẻ nhất 1.200.000đ" });
    expect(task?.messages).toHaveLength(1);
    const nested = task!.messages![0]!;
    // As react-ag-ui materializes a subagent live: id = subagentRunId, its name in metadata.custom.agui.
    expect(nested).toMatchObject({ id: SUB, role: "assistant", status: { type: "complete", reason: "unknown" }, metadata: { custom: { agui: { name: "researcher" } } } });
    expect(nested.content).toEqual([
      expect.objectContaining({ type: "tool-call", toolCallId: "s-call-1", toolName: "search", result: [1200000] }),
      { type: "text", text: "Rẻ nhất" },
    ]);
  });

  test.each([
    ["running", { type: "running" }],
    ["suspended", { type: "requires-action", reason: "interrupt" }],
    ["failed", { type: "incomplete", reason: "error" }],
  ] as const)("a %s subagent has the status react-ag-ui gives it live", (status, expected) => {
    const nested = toolParts(byId(toThreadMessages(rows(status), "a2"), "a1")?.message)[0]?.messages?.[0];
    expect(nested?.status).toEqual(expected);
  });

  test("an approval open inside the subagent: the holder requires action and carries it, the nested call can be approved", () => {
    const interrupt = approval("i1", "s-call-1", "search");
    const all = rows("suspended", { interrupts: [interrupt] }).slice(0, 3);
    const holder = byId(toThreadMessages(all, "s-a1"), "a1")?.message;
    expect(holder?.status).toEqual({ type: "requires-action", reason: "interrupt" });
    expect(holder?.metadata.custom).toEqual({ agui: { interrupts: [interrupt] } });
    const nestedCall = toolParts(toolParts(holder)[0]?.messages?.[0])[0];
    expect(nestedCall?.approval).toEqual({ id: "i1", prompt: "Allow the assistant to run search?" });
    expect(toolCardState({ ...nestedCall!, status: { type: "requires-action" }, now: 0 })).toBe("waiting");
  });

  test("a head on a subagent row moves to the message it hangs from", () => {
    expect(toThreadMessages(rows("running").slice(0, 5), "s-a2").headId).toBe("a1");
  });

  test("a subagent no holder lists stays flat, as live", () => {
    const flat = rows().map((entry) => (entry.id === "a1" ? { ...entry, subagents: undefined } : entry));
    const ids = toThreadMessages(flat, "a2").messages.map((item) => item.message.id);
    expect(ids).toEqual(["u1", "a1", "s-a1", "s-a2", "a2"]);
  });

  test("a subagent's own subagent nests one level deeper", () => {
    const inner = { subagentRunId: "tools:sub-2", name: "checker", parentToolCallId: "s-task-2", parentSubagentRunId: SUB, status: "completed" as const };
    const all = [
      ...rows().slice(0, 2),
      row({ id: "s-a1", role: "assistant", parentId: "a1", subagentRunId: SUB, toolCalls: [call("s-task-2", "task", "{}")], subagents: [inner] }),
      row({ id: "ss-a1", role: "assistant", parentId: "s-a1", subagentRunId: "tools:sub-2", content: "OK" }),
    ];
    const outer = toolParts(byId(toThreadMessages(all, "ss-a1"), "a1")?.message)[0]?.messages?.[0];
    const deeper = toolParts(outer)[0]?.messages?.[0];
    expect(deeper).toMatchObject({ id: "tools:sub-2", metadata: { custom: { agui: { name: "checker", parentSubagentRunId: SUB } } } });
    expect(deeper?.content).toEqual([{ type: "text", text: "OK" }]);
  });
});

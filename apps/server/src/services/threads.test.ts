import { describe, expect, test } from "vitest";
import { A2UI_CATALOG, A2UI_MAX_BYTES, ThreadHistoryResponseSchema } from "@ownbot/contracts";
import { assembleThreadHistory } from "./threads.ts";

type History = Parameters<typeof assembleThreadHistory>[0];
type Interrupt = Parameters<typeof assembleThreadHistory>[2][number];
const at = new Date("2026-11-11T00:00:00.000Z");

function interrupt(id: string, anchorMessageId: string, toolCallId: string | null): Interrupt {
  return {
    id, anchorMessageId, toolCallId, userId: "user", botId: "bot", threadId: "thread", runId: "run",
    kind: "approval_required", origin: null, remoteInterruptId: null, subagentRunId: null,
    parentSubagentRunId: null, parentToolCallId: null, originalToolName: null, reason: "tool_call",
    effectId: null, handOffReason: null, skillPreview: null, status: "pending", decision: null, resolvedByRunId: null, question: null, confirmBlock: null, secretPrompt: null, answer: null,
    expiresAt: at, createdAt: at, resolvedAt: null,
  };
}

describe("assembleThreadHistory", () => {
  test("restores a host-posted draft card from chat history", () => {
    const sessionId = crypto.randomUUID();
    const teachDraft = {
      botId: crypto.randomUUID(), sessionId, truncated: false, draft: {
        name: "export-orders", description: "Download the orders", whenToUse: "On request", steps: ["Click Export"],
        inputs: ["Date range"], checks: [], askFirst: [], source: "teach_task",
      },
    };
    const posted = { id: sessionId, parentId: null, threadId: "thread", runId: null, role: "assistant", createdAt: at,
      content: { text: teachDraft.draft.description, teachDraft } };
    const untrusted = { ...posted, id: "agent", runId: "run" };
    const response = ThreadHistoryResponseSchema.parse(assembleThreadHistory({
      rows: [posted, untrusted], headId: posted.id, runId: null,
    }, [], [], [], null));
    expect(response.messages[0]?.teachDraft).toEqual(teachDraft);
    expect(response.messages[1]?.teachDraft).toBeUndefined();
  });

  test("sends only headers for 50 large visuals in the polled history", () => {
    const surfaces = Array.from({ length: 50 }, () => {
      const surfaceId = crypto.randomUUID();
      return {
        surfaceId, revision: 1, anchorMessageId: crypto.randomUUID(), toolCallId: crypto.randomUUID(),
        botName: "Atlas", summary: "Daily orders", catalogId: A2UI_CATALOG, catalogRevision: 1, schemaVersion: "0.9.1",
        a2ui_operations: [
          { version: "v0.9", createSurface: { surfaceId, catalogId: A2UI_CATALOG } },
          { version: "v0.9", updateComponents: { surfaceId, components: [{ id: "root", component: "OwnBotChart", data: { path: "/data" } }] } },
          { version: "v0.9", updateDataModel: { surfaceId, path: "/", value: { data: { title: "Orders", kind: "line", series: ["Orders"],
            points: Array.from({ length: 5000 }, (_, index) => ({ label: `Orders on work day ${index + 1}`, values: [index] })) } } } },
        ],
      };
    });
    const rows: History["rows"] = surfaces.map((surface, index) => ({
      id: surface.anchorMessageId, parentId: surfaces[index - 1]?.anchorMessageId ?? null, threadId: "thread", runId: "run",
      role: "assistant", content: { text: "", surfaces: [surface], toolCalls: [{ id: surface.toolCallId, type: "function", function: { name: "ui_show", arguments: '{"template":"chart"}' } }] }, createdAt: at,
    }));
    const response = assembleThreadHistory({ rows, headId: rows.at(-1)!.id, runId: null }, [], [], [], null);
    expect(Buffer.byteLength(JSON.stringify(surfaces[0]))).toBeLessThanOrEqual(A2UI_MAX_BYTES);
    expect(Buffer.byteLength(JSON.stringify(response))).toBeLessThan(40_000);
    const parsed = ThreadHistoryResponseSchema.parse(response);
    expect(parsed.messages.flatMap(({ surfaces }) => surfaces ?? [])).toHaveLength(50);
    const { a2ui_operations: _body, ...header } = surfaces[0]!;
    expect(parsed.messages[0]!.surfaces).toEqual([{ ...header, template: "chart", title: "Orders" }]);
  });
  test("detaches parents across the reset boundary and heads the earlier branch", () => {
    const base = { threadId: "thread", runId: null, role: "user", content: { text: "Hello" }, createdAt: at };
    const reset = { resetSeq: 7, clearedAt: at.toISOString() };
    const current = {
      rows: [{ ...base, id: "first", parentId: "old" }, { ...base, id: "second", parentId: "first" }],
      headId: "second", runId: null, reset,
    };
    const earlier = {
      rows: [{ ...base, id: "old", parentId: null }, { ...base, id: "branch", parentId: "old" }, { ...base, id: "last", parentId: "old" }],
      headId: "second", runId: null, reset,
    };
    expect(assembleThreadHistory(current, [], [], [], null)).toMatchObject({
      reset, headId: "second", messages: [{ id: "first", parentId: null }, { id: "second", parentId: "first" }],
    });
    expect(assembleThreadHistory(earlier, [], [], [], null, { scope: "earlier" })).toMatchObject({ headId: "last" });
    expect(assembleThreadHistory(earlier, [], [], [], null, { scope: "earlier", messageId: "branch" })).toMatchObject({ headId: "branch" });
  });

  test("an approval of a catalog call names the tool inside it, and an agent's own approval keeps its name", () => {
    const call = { id: "call", type: "function", function: { name: "tool_call", arguments: JSON.stringify({ id: "schedule_create", arguments: { name: "Drink water" } }) } };
    const row = { id: "a", parentId: null, threadId: "thread", runId: "run", role: "assistant", content: { text: "", toolCalls: [call] }, createdAt: at };
    const response = assembleThreadHistory({ rows: [row], headId: "a", runId: null }, [], [
      interrupt("host", "a", "call"), { ...interrupt("agent", "a", "call"), kind: "remote_approval" },
    ], [], null);
    expect(response.messages[0]!.interrupts?.map(({ message }) => message)).toEqual([
      "Allow the assistant to run schedule_create?", "Allow the agent to run tool_call?",
    ]);
  });

  test("keeps message and reaction order, anchors approvals and omits orphan interrupts", () => {
    const call = { id: "call", type: "function", function: { name: "rename_thread", arguments: "{}" } };
    const history: History = {
      rows: [
        { id: "u", threadId: "thread", parentId: null, runId: "run", role: "user", content: { text: "Hello" }, createdAt: at },
        { id: "a", threadId: "thread", parentId: "u", runId: "run", role: "assistant", content: { text: "Ready", toolCalls: [call] }, createdAt: at },
      ],
      headId: "a", runId: null,
    };
    const before = structuredClone(history);
    const response = assembleThreadHistory(history, [
      { messageId: "a", emoji: "❤️", count: 2, reacted: true },
      { messageId: "a", emoji: "👍", count: 1, reacted: false },
    ], [
      interrupt("open", "a", "call"), interrupt("orphan", "missing", "call"), interrupt("no-call", "a", null),
      { ...interrupt("open-question", "a", "call"), kind: "question" },
    ], [
      interrupt("expired", "a", "call"), interrupt("missing-call", "a", "other"),
      { ...interrupt("expired-question", "a", "call"), kind: "question" },
    ], { runId: "active", startSeq: 17 });

    expect(response.messages.map((message) => [message.id, message.parentId, message.content])).toEqual([
      ["u", null, "Hello"], ["a", "u", "Ready"],
    ]);
    expect(response.messages[0]!.reactions).toEqual([]);
    expect(response.messages[1]!.reactions).toEqual([
      { emoji: "❤️", count: 2, reacted: true }, { emoji: "👍", count: 1, reacted: false },
    ]);
    expect(response.messages[1]!.interrupts).toEqual([expect.objectContaining({ id: "open", toolCallId: "call" })]);
    expect(response.messages[1]!.expiredInterrupts).toEqual([{ id: "expired", toolCallId: "call" }]);
    expect(response.headId).toBe("a");
    expect(response.activeRun).toEqual({ runId: "active", startSeq: 17 });
    expect(history).toEqual(before);
  });

  test("an empty history keeps its null head and inactive run", () => {
    expect(assembleThreadHistory({ rows: [], headId: null, runId: null }, [], [], [], null)).toEqual({
      messages: [], headId: null, activeRun: null,
    });
  });

  test("omits empty assistant rows and reconnects their descendants and the head", () => {
    const base = { threadId: "thread", runId: "run", createdAt: at };
    const history: History = {
      rows: [
        { ...base, id: "user", parentId: null, role: "user", content: { text: "Hello" } },
        { ...base, id: "blank", parentId: "user", role: "assistant", content: { text: "" } },
        { ...base, id: "answer", parentId: "blank", role: "assistant", content: { text: "Ready" } },
        { ...base, id: "whitespace", parentId: "answer", role: "assistant", content: { text: " " } },
      ],
      headId: "whitespace", runId: null,
    };

    const response = assembleThreadHistory(history, [], [], [], null);

    expect(response.messages.map(({ id, parentId }) => [id, parentId])).toEqual([["user", null], ["answer", "user"]]);
    expect(response.headId).toBe("answer");
  });

  test("keeps an attachment-only assistant reply and its place in the thread", () => {
    const attachment = { artifactId: "e6bae4dc-e4c8-47ca-8ab9-eb56b14efd44", name: "notes.txt", mediaType: "text/plain", sizeBytes: 10 };
    const history: History = {
      rows: [{ id: "reply", threadId: "thread", parentId: null, runId: "run", role: "assistant", content: { text: "", attachments: [attachment] }, createdAt: at }],
      headId: "reply", runId: null,
    };

    const response = assembleThreadHistory(history, [], [], [], null);

    expect(response.messages).toMatchObject([{ id: "reply", content: "", attachments: [attachment] }]);
    expect(response.headId).toBe("reply");
  });
});

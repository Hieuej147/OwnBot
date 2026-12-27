import type { ThreadMessage } from "@assistant-ui/react-native";
import { readTaskCreateResult, rowToThreadMessage, runActivityParts, toolLineContent, toolLineLabel, toolLineOutcome } from "@ownbot/client-core";
import { A2UI_PART_NAME, PROVIDER_ACTIVITY_TOOL } from "@ownbot/contracts";
import { expect, test } from "vitest";
import { pendingApproval, projectTranscript } from "./transcript-parts";

const plan = (status: "pending" | "in_progress" | "completed") => ({ steps: [{ title: "Đọc ghi chú", status }] });
const reply = (id: string, content: ThreadMessage["content"]) =>
  ({ ...rowToThreadMessage({ id, role: "assistant", content: "", createdAt: new Date(0) }), content }) as ThreadMessage;
const step = (toolCallId: string, tool: string) => ({
  type: "tool-call" as const, toolCallId, toolName: PROVIDER_ACTIVITY_TOOL, args: { tool }, argsText: JSON.stringify({ tool }),
});

test("a turn shows its latest plan on the message that opens it, and a Claude todo list is not listed as a step", () => {
  const user = rowToThreadMessage({ id: "user", role: "user", content: "Tóm tắt giúp tôi", createdAt: new Date(0) });
  const first = reply("first", [{ type: "data", name: "agui-activity/PLAN", data: plan("in_progress") }, step("todo", "TodoWrite"), step("read", "Read")]);
  const second = reply("second", [{ type: "data", name: "agui-activity/PLAN", data: plan("completed") }, { type: "text", text: "Xong." }]);
  const rows = projectTranscript([user, first, second]);
  expect(rows.map(({ plan }) => plan)).toEqual([undefined, plan("completed"), undefined]);
  expect(rows[1]?.parts).toMatchObject([{ kind: "trace", step: { id: "read" } }]);
});

test("an accepted turn waits until it shows output", () => {
  const user = rowToThreadMessage({ id: "user", role: "user", content: "Hi", createdAt: new Date(0) });
  expect(runActivityParts([user], true).hasParts).toBe(false);
  expect(runActivityParts([user, reply("accepted", [])], true).hasParts).toBe(false);
  expect(runActivityParts([user, reply("text", [{ type: "text", text: "Hello" }])], true).hasParts).toBe(true);
  expect(runActivityParts([user, reply("tool", [step("read", "Read")])], true).hasParts).toBe(true);
  expect(runActivityParts([user, reply("reasoning", [{ type: "reasoning", text: "Check the page." }])], true).hasParts).toBe(true);
});

test("a malformed plan part shows no plan", () => {
  const rows = projectTranscript([reply("only", [{ type: "data", name: "agui-activity/PLAN", data: { steps: [] } }])]);
  expect(rows[0]?.plan).toBeUndefined();
});

test("a successful task creation is displayed inline on mobile and pending approval steps stay available", () => {
  const ids = { taskId: "00000000-0000-4000-8000-000000000001", threadId: "00000000-0000-4000-8000-000000000002" };
  const part = { type: "tool-call" as const, toolName: "task_create", args: {}, argsText: "{}" };
  const [row] = projectTranscript([reply("created", [
    { ...part, toolCallId: "done", result: ids },
    { ...part, toolCallId: "pending" },
  ])]);
  expect(row?.parts).toMatchObject([
    { kind: "trace", step: { id: "done" } }, { kind: "trace", step: { id: "pending" } },
  ]);
  const first = row?.parts[0];
  expect(first?.kind === "trace" && first.step.part.type === "tool-call" && readTaskCreateResult(first.step.part))
    .toEqual({ taskId: ids.taskId, threadId: ids.threadId });
});

test("a visual placed by a marker moves to the answer that places it", () => {
  const placedId = crypto.randomUUID();
  const looseId = crypto.randomUUID();
  const preview = (surfaceId: string) => ({ type: "data" as const, name: A2UI_PART_NAME, data: { surfaceId, runId: crypto.randomUUID(), tool: "html_render", status: "building", progressTokens: 20 } });
  const rows = projectTranscript([
    reply("tools", [step("call", "html_render"), preview(placedId), preview(looseId)]),
    reply("answer", [{ type: "text", text: `Intro\n[[visual:${placedId}]]\nNext` }]),
  ]);
  expect(rows[0]!.surfaces.map(({ id }) => id)).toEqual([looseId]);
  expect(rows[1]!.surfaces).toEqual([expect.objectContaining({ id: placedId, placed: true })]);
});

test("keeps reasoning timing and browser adjacency across messages in the same turn", () => {
  const thinking = { type: "reasoning" as const, text: "Check the page.", timing: { startedAt: 0, completedAt: 1500 } };
  const [first, second] = projectTranscript([
    reply("first", [thinking, step("open", "browser_navigate")]),
    reply("second", [step("read", "browser_snapshot"), { type: "text", text: "The page loaded." }, step("click", "browser_act")]),
  ]);
  expect(first?.parts).toMatchObject([
    { kind: "trace", step: { part: { type: "reasoning", timing: thinking.timing } } },
    { kind: "browser", steps: [{ item: { id: "open" } }, { item: { id: "read" } }] },
  ]);
  expect(second?.parts).toMatchObject([
    { kind: "text", text: "The page loaded." },
    { kind: "trace", step: { id: "click" } },
  ]);
});

test("keeps a linked approval out of a browser disclosure", () => {
  const first = step("open", "browser_navigate");
  const ask = step("ask", "browser_act");
  const last = step("snapshot", "browser_snapshot");
  const interrupts = [{ id: "approval", reason: "tool_call", toolCallId: "ask" }];
  const [row] = projectTranscript([reply("answer", [first, ask, last])], "thread", interrupts);
  expect(row?.parts.map(({ kind }) => kind)).toEqual(["trace", "trace", "trace"]);
  expect(pendingApproval(ask, interrupts)).toBe("approval");
});

test("formats a native command line from input on mobile", () => {
  const args = { tool: "Bash", input: { command: "cat notes.md" } };
  const part = { ...step("read", "Bash"), args, argsText: JSON.stringify(args) };
  expect(toolLineContent(part)).toEqual({ icon: "terminal", label: "Ran a command", detail: "cat notes.md" });
  const outcome = toolLineOutcome({ status: { type: "complete" }, now: 0, artifact: { error: "refused" }, result: "Denied" });
  expect(toolLineLabel("Ran a command", outcome)).toBe("Blocked: Ran a command");
});

test("keeps a visual at its tool when the answer has no marker", () => {
  const surfaceId = crypto.randomUUID();
  const data = { surfaceId, catalogId: "ownbot", catalogRevision: 1, schemaVersion: "0.9.1", toolCallId: "visual-tool",
    anchorMessageId: "tools", botName: "Scout", summary: "Plan details.", revision: 1 };
  const [toolRow, answer] = projectTranscript([
    reply("tools", [step("visual-tool", "ui_show"), { type: "text", text: "Tool follow-up." }]),
    reply("answer", [{ type: "data", name: A2UI_PART_NAME, data }, { type: "text", text: "Plan details." }]),
  ]);
  expect(toolRow?.surfaces).toMatchObject([{ id: surfaceId, index: 0 }]);
  expect(answer?.surfaces).toEqual([]);
});

test("two markers for the same visual use the first text position", () => {
  const surfaceId = crypto.randomUUID();
  const marker = `[[visual:${surfaceId}]]`;
  const rows = projectTranscript([
    reply("tools", [{ type: "data", name: A2UI_PART_NAME, data: {
      surfaceId, runId: crypto.randomUUID(), tool: "ui_show", status: "building", progressTokens: 0,
    } }]),
    reply("first", [{ type: "text", text: marker }, { type: "text", text: marker }]),
    reply("second", [{ type: "text", text: marker }]),
  ]);
  expect(rows.map(({ surfaces }) => surfaces)).toEqual([[], [expect.objectContaining({ index: 0, placed: true })], []]);
});

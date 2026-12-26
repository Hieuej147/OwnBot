import type { ThreadMessage } from "@assistant-ui/react-native";
import { rowToThreadMessage } from "@ownbot/client-core";
import { A2UI_PART_NAME, PROVIDER_ACTIVITY_TOOL } from "@ownbot/contracts";
import { expect, test } from "vitest";
import { awaitingOutput, projectTranscript } from "./transcript-parts";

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
  expect(rows[1]?.steps.map(({ id }) => id)).toEqual(["read"]);
});

test("an accepted turn waits until it shows output", () => {
  const user = rowToThreadMessage({ id: "user", role: "user", content: "Hi", createdAt: new Date(0) });
  expect(awaitingOutput([user])).toBe(true);
  expect(awaitingOutput([user, reply("accepted", [])])).toBe(true);
  expect(awaitingOutput([user, reply("text", [{ type: "text", text: "Hello" }])])).toBe(false);
  expect(awaitingOutput([user, reply("tool", [step("read", "Read")])])).toBe(false);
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
  expect(row?.tasks).toEqual([{ id: ids.taskId, callId: "done" }]);
  expect(row?.steps.map(({ id }) => id)).toEqual(["pending"]);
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
  const [row] = projectTranscript([
    reply("first", [thinking, step("open", "browser_navigate")]),
    reply("second", [step("read", "browser_snapshot"), { type: "text", text: "The page loaded." }, step("click", "browser_act")]),
  ]);
  expect(row?.steps.map(({ part }) => part.type)).toEqual(["reasoning", "tool-call", "tool-call", "tool-call"]);
  expect(row?.steps[0]?.part.timing).toEqual(thinking.timing);
  expect(row?.steps.map(({ breakBefore }) => breakBefore)).toEqual([false, false, false, true]);
});

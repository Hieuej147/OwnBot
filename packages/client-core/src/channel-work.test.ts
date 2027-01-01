import { expect, test } from "vitest";
import type { ChannelTask } from "@ownbot/contracts";
import { awaitingReplies, LIVE_DRAFT_LIMIT, liveDraftTargets, pausedGroups, stopTargets, workingBots, workingSentence } from "./channel-work.ts";

let next = 0;
const id = () => `00000000-0000-4000-8000-${String(++next).padStart(12, "0")}`;
function task(patch: Partial<ChannelTask>): ChannelTask {
  return {
    id: id(), channelId: "c", recipientBotId: "writer", operationId: "op", status: "admitted", discardReason: null,
    request: { id: id(), seq: 1, kind: "message", author: { kind: "bot", botId: "lead", name: "Lead" }, text: "draft it", replyToMessageId: null, routing: null, tasks: [], createdAt: "" },
    resultMessageId: null, executionThreadId: null, runId: null, kind: "request", parentTaskId: null, requestedByBotId: null,
    waitingForPerson: false, createdAt: "", updatedAt: "", ...patch,
  } as ChannelTask;
}

test("working bots are the running ones, once each; a run waiting for the person is not working", () => {
  expect(workingBots([
    task({ recipientBotId: "writer" }), task({ recipientBotId: "editor" }), task({ recipientBotId: "writer" }),
    task({ recipientBotId: "queued", status: "queued" }), task({ recipientBotId: "asks", waitingForPerson: true }), task({ recipientBotId: "done", status: "completed" }),
  ])).toEqual(["writer", "editor"]);
  expect(workingSentence([])).toBe("");
  expect(workingSentence(["Writer"])).toBe("Writer is working");
  expect(workingSentence(["Writer", "Editor"])).toBe("Writer and Editor are working");
  expect(workingSentence(["A", "B", "C"])).toBe("A, B, and C are working");
});

test("the answers a member waits for show while any part it gave is open, each with its state", () => {
  const parent = task({ status: "completed", recipientBotId: "lead" });
  const asked = task({ kind: "subtask", parentTaskId: parent.id, requestedByBotId: "lead", recipientBotId: "writer", status: "queued" });
  const replied = task({ kind: "subtask", parentTaskId: parent.id, requestedByBotId: "lead", recipientBotId: "editor", status: "completed" });
  expect(awaitingReplies([parent, asked, replied])).toEqual([{
    parentTaskId: parent.id, askerBotId: "lead",
    rows: [
      { taskId: asked.id, botId: "writer", state: "asked", request: "draft it", waitingForPerson: false, reply: false },
      { taskId: replied.id, botId: "editor", state: "replied", request: "draft it", waitingForPerson: false, reply: false },
    ],
  }]);
  expect(awaitingReplies([parent, { ...asked, status: "failed" }, replied])).toEqual([]);
});

test("one Stop names the top of each open piece of work once", () => {
  const root = task({ status: "completed" });
  const sub = task({ kind: "subtask", parentTaskId: root.id });
  const continuation = task({ kind: "continuation", parentTaskId: root.id, status: "queued" });
  const other = task({});
  const ended = task({ status: "cancelled" });
  expect(stopTargets([root, sub, continuation, other, ended])).toEqual([root.id, other.id]);
  // A subtask whose parent the page does not know is its own top.
  expect(stopTargets([sub])).toEqual([sub.id]);
});

test("a member's replies to other members wait with its parts, and a failed reply counts as answered", () => {
  const parent = task({ recipientBotId: "lead" });
  const reply = task({ kind: "reply", parentTaskId: parent.id, requestedByBotId: "lead", recipientBotId: "writer", status: "queued" });
  const part = task({ kind: "subtask", parentTaskId: parent.id, requestedByBotId: "lead", recipientBotId: "editor", status: "failed" });
  expect(awaitingReplies([parent, reply, part])[0]!.rows.map((row) => [row.botId, row.state, row.reply])).toEqual([["writer", "asked", true], ["editor", "failed", false]]);
  expect(awaitingReplies([parent, { ...reply, status: "failed" }])).toEqual([]);
});

test("paused work shows once per tree, named by its top task, with every paused bot", () => {
  const root = task({ recipientBotId: "lead", status: "paused" });
  const sub = task({ kind: "subtask", parentTaskId: root.id, recipientBotId: "writer", status: "paused" });
  const nested = task({ kind: "subtask", parentTaskId: sub.id, recipientBotId: "writer", status: "paused" });
  const orphan = task({ kind: "subtask", parentTaskId: "gone", recipientBotId: "editor", status: "paused" });
  const stopped = task({ recipientBotId: "editor", status: "cancelled" });
  expect(pausedGroups([root, sub, nested, orphan, stopped])).toEqual([
    { top: root, botIds: ["lead", "writer"], taskIds: [root.id, sub.id, nested.id] },
    { top: orphan, botIds: ["editor"], taskIds: [orphan.id] },
  ]);
});

test("live drafts follow running tasks with a run, oldest first, up to the limit", () => {
  const running = Array.from({ length: LIVE_DRAFT_LIMIT + 1 }, (_, index) => task({ runId: id(), executionThreadId: id(), request: { ...task({}).request, seq: 10 - index } }));
  const waiting = task({ runId: id(), executionThreadId: id(), waitingForPerson: true });
  const queued = task({ status: "queued" });
  const unstarted = task({ runId: null, executionThreadId: id() });
  const done = task({ status: "completed", runId: id(), executionThreadId: id() });
  const targets = liveDraftTargets([...running, waiting, queued, unstarted, done]);
  expect(targets).toHaveLength(LIVE_DRAFT_LIMIT);
  expect(targets.map((target) => target.id)).toEqual([...running].reverse().slice(0, LIVE_DRAFT_LIMIT).map((target) => target.id));
  expect(targets[0]).toMatchObject({ runId: running.at(-1)!.runId, executionThreadId: running.at(-1)!.executionThreadId });
  expect(liveDraftTargets([waiting])).toMatchObject([{ runId: waiting.runId, waitingForPerson: true }]);
  const dated = task({ runId: id(), executionThreadId: id(), runStartedAt: "2026-12-31T10:00:00.000Z" });
  expect(liveDraftTargets([waiting, dated]).map((target) => target.runStartedAt)).toEqual([Date.parse("2026-12-31T10:00:00.000Z"), undefined]);
});

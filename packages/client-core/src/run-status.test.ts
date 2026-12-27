import { expect, test } from "vitest";
import { clearRunCompletion, getRunCompletion, noteRunCompletionFrame } from "./run-completion.ts";
import { runActivityParts, runStatus } from "./run-status.ts";
import { rowToThreadMessage } from "./history-messages.ts";
import { PROVIDER_ACTIVITY_TOOL } from "@ownbot/contracts";

const tool = (toolName: string, args = {}) => ({ toolName, args, argsText: JSON.stringify(args) });

test.each([
  ["browser_navigate", "Using the browser", "working"],
  ["run_command", "Running a command", "working"],
  ["web_search", "Searching the web", "working"],
  ["mcp__ownbot__ui_show", "Preparing a visual", "working"],
  ["channel_assign", "Handing off", "handoff"],
  ["channel_transfer", "Handing off", "handoff"],
  ["channel_reply", "Working", "working"],
  ["unrecognized_private_tool", "Working", "working"],
  ["browser_unrecognized_private_tool", "Working", "working"],
])("uses the shared status for the group tool %s", (name, label, motion) => {
  expect(runStatus({ hasParts: true, waiting: false, active: tool(name) }, { group: true })).toEqual({ motion, label });
});

test.each([
  [tool("ui_show"), "Preparing a visual"],
  [tool("ui_update"), "Preparing a visual"],
  [tool("html_render"), "Preparing a visual"],
  [tool("mcp__ownbot__ui_show"), "Preparing a visual"],
  [tool(PROVIDER_ACTIVITY_TOOL, { tool: "Bash" }), "Running a command"],
  [tool("my_computer_write_file"), "Working with files"],
  [tool("web_search"), "Searching the web"],
  [tool("WebFetch"), "Searching the web"],
  [tool("browser_snapshot"), "Using the browser"],
  [tool("my_computer_ui_tree"), "Using the browser"],
  [tool("search_memories"), "Checking memory"],
  [tool("unknown_tool"), "Working"],
])("labels the pending tool %j", (active, label) => {
  expect(runStatus({ hasParts: true, waiting: false, active })).toEqual({ motion: "working", label });
});

test("shows a status throughout quiet parts of a run and shows waits and retries when text is quiet", () => {
  const empty = { hasParts: false, waiting: false };
  const quiet = { ...empty, hasParts: true };
  expect(runStatus(empty)).toEqual({ motion: "thinking", label: "Thinking" });
  expect(runStatus(empty, { workerNotice: "Waiting for a worker" })).toEqual({ motion: "waiting", label: "Waiting for a worker" });
  expect(runStatus(quiet, { streaming: true })).toBeUndefined();
  expect(runStatus(quiet, { workerNotice: "Waiting for a worker" })).toEqual({ motion: "working", label: "Working" });
  expect(runStatus({ ...quiet, waiting: true }, { streaming: true })).toBeUndefined();
  expect(runStatus({ ...quiet, waiting: true })).toEqual({ motion: "waiting", label: "Waiting for you" });
  expect(runStatus(quiet, { retry: "Reconnecting to the provider…" })).toEqual({ motion: "rate-limited", label: "Reconnecting to the provider…" });
  expect(runStatus({ ...quiet, active: tool("web_search") }, { toolInView: true })).toEqual({ motion: "working", label: undefined });
});

const empty = { hasParts: false, waiting: false };

test.each([
  ["start", empty, {}, { motion: "thinking", label: "Thinking" }],
  ["text work", { ...empty, hasParts: true }, {}, { motion: "working", label: "Working" }],
  ["approval or question", { ...empty, waiting: true }, {}, { motion: "waiting", label: "Waiting for you" }],
  ["worker wait", empty, { workerNotice: "Waiting for a worker" }, { motion: "waiting", label: "Waiting for a worker" }],
  ["provider retry", empty, { retry: "Reconnecting to the provider…" }, { motion: "rate-limited", label: "Reconnecting to the provider…" }],
  ["task creation", { ...empty, hasParts: true, active: tool("task_create") }, { toolInView: true }, { motion: "handoff", label: "Handing off" }],
  ["bot message", { ...empty, hasParts: true, active: tool("send_message") }, {}, { motion: "handoff", label: "Messaging a bot" }],
  ["group dispatch", empty, { source: "handoff" }, { motion: "handoff", label: "Handing off" }],
  ["work after dispatch", { ...empty, hasParts: true }, { source: "handoff" }, { motion: "working", label: "Working" }],
  ["delegation tool", { ...empty, hasParts: true, active: tool("channel_assign") }, {}, { motion: "handoff", label: "Handing off" }],
  ["routine work", { ...empty, hasParts: true }, { source: "routine", streaming: true }, { motion: "routine", label: "Running a routine" }],
  ["completion", empty, { outcome: "completed" }, { motion: "done", label: "Done" }],
  ["failure", empty, { outcome: "failed" }, { motion: "failed", label: undefined }],
] satisfies [string, Parameters<typeof runStatus>[0], Parameters<typeof runStatus>[1], ReturnType<typeof runStatus>][] )(
  "shows the matching motion for %s", (_moment, activity, options, status) => {
    expect(runStatus(activity, options)).toEqual(status);
  },
);

test("only successful terminal frames start a completion motion", () => {
  noteRunCompletionFrame("thread", "run", { type: "RUN_FINISHED", outcome: { type: "interrupt" } });
  noteRunCompletionFrame("thread", "run", { type: "RUN_ERROR" });
  expect(getRunCompletion("thread")).toBeUndefined();
  noteRunCompletionFrame("thread", "run", { type: "RUN_FINISHED", outcome: { type: "success" } });
  expect(getRunCompletion("thread")).toEqual({ runId: "run", playing: true });
  clearRunCompletion("thread");
});

test("tracks text across parts and excludes tools from the previous turn", () => {
  const user = rowToThreadMessage({ id: "user", role: "user", content: "Go ahead", createdAt: new Date(0) });
  const reply = rowToThreadMessage({ id: "reply", role: "assistant", content: "A lead line", createdAt: new Date(0) });
  expect(runActivityParts([reply, user], true)).toMatchObject({ hasParts: false, waiting: false, text: "" });
  expect(runActivityParts([user, reply], true)).toMatchObject({ hasParts: true, text: "A lead line" });
});

test("approval and questions stay waiting until resolved", () => {
  const assistant = rowToThreadMessage({ id: "reply", role: "assistant", content: "", createdAt: new Date(0) });
  if (assistant.role !== "assistant") throw new Error("Expected an assistant message");
  const call = { ...tool("ask_user"), type: "tool-call" as const, toolCallId: "question" };
  const approval = { ...tool("run_command"), type: "tool-call" as const, toolCallId: "command", approval: { id: "prompt" } };
  const waiting = (part: typeof call) => runActivityParts([{ ...assistant, content: [part] }], true).waiting;
  expect(waiting(call)).toBe(true);
  expect(waiting(approval)).toBe(true);
  expect(runActivityParts([{ ...assistant, content: [{ ...call, result: "Yes" }] }], true).waiting).toBe(false);
});

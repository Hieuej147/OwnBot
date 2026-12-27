import { expect, test } from "vitest";
import { runActivityParts, runStatus } from "./run-status.ts";
import { rowToThreadMessage } from "./history-messages.ts";
import { PROVIDER_ACTIVITY_TOOL } from "@ownbot/contracts";

const tool = (toolName: string, args = {}) => ({ toolName, args, argsText: JSON.stringify(args) });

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
  [tool("send_message"), "Messaging a bot"],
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

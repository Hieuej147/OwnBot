import { afterEach, expect, test, vi } from "vitest";
import { act, createElement, Fragment, useEffect, useSyncExternalStore } from "react";
import { AssistantRuntimeProvider, ThreadPrimitive, useAuiState, useExternalStoreRuntime, type ThreadMessage, type ThreadAssistantMessagePart, type ToolCallMessagePart } from "@assistant-ui/react";
import { button, click, mount, settled, type Mounted } from "../bots/connectors/test-dom";
import { QueryClient, QueryClientProvider } from "@tanstack/react-query";
import { A2UI_PART_NAME, ASK_UI_TOOL, ASK_USER_TOOL, CLAUDE_QUESTION_TOOL, PROVIDER_ACTIVITY_TOOL, PROVIDER_RETRY_EVENT, RUN_AGENT_TOOL } from "@ownbot/contracts";
import { clearProviderRetry, clearRunCompletion, getRunCompletion, noteProviderRetryFrame, noteRunCompletionFrame, releaseRunCompletion, subscribeRunCompletion } from "@ownbot/client-core";
import ThreadActivity from "./thread-activity";
import RunErrorNotice from "./run-error-notice";
import { ONE_SHOT_MS, runMotion } from "@ownbot/client-core";
import type { Bot } from "../../lib/bots/types";
import Message from "./message";
import { toolRenderers, TranscriptPartsProvider } from "./tool-card";
import { ThreadReactionsProvider } from "../reactions/thread-reactions";
import { ChatBotProvider } from "../../lib/chat/chat-bot";
import { createRunErrorStore, RunErrorProvider, useRunError } from "../../lib/chat/run-errors";
import { useRunActivity } from "../../lib/chat/use-run-activity";

const worker = vi.hoisted(() => ({ ready: true, draining: undefined as "backup" | "update" | undefined }));
vi.mock("../../api/notifications", () => ({ workerStatus: async () => ({ ...worker, workers: worker.ready ? 1 : 0, queued: 1, unpublished: 0, pendingDeliveries: 0, uncertainDeliveries: 0 }) }));
globalThis.getComputedStyle = window.getComputedStyle.bind(window);
globalThis.requestAnimationFrame = (callback) => setTimeout(() => callback(0), 0) as unknown as number;
globalThis.cancelAnimationFrame = (id) => clearTimeout(id);

let mounted: Mounted | undefined;
let turn = 0;
afterEach(() => { mounted?.unmount(); mounted = undefined; worker.ready = true; worker.draining = undefined; showTool = undefined; turn++; clearRunCompletion("thread"); reduced = false; vi.useRealTimers(); });
const queries = new QueryClient({ defaultOptions: { queries: { retry: false } } });
afterEach(() => { queries.clear(); clearProviderRetry("thread", "run"); });
// The bot avatar beside Thinking reads the reduced-motion preference and pauses off screen;
// jsdom has neither matchMedia nor IntersectionObserver.
let reduced = false;
window.matchMedia = ((query: string) => ({ matches: reduced && query.includes("prefers-reduced-motion"), media: query, addEventListener: () => {}, removeEventListener: () => {} })) as unknown as typeof window.matchMedia;
let showTool: ((visible: boolean) => void) | undefined;
globalThis.IntersectionObserver = class {
  constructor(private callback: IntersectionObserverCallback) {}
  observe(target: Element) {
    if (target.hasAttribute("data-running-tool-ids")) {
      showTool = (isIntersecting) => this.callback([{ target, isIntersecting } as IntersectionObserverEntry], this as unknown as IntersectionObserver);
      showTool(true);
    }
  }
  unobserve() {}
  disconnect() {}
} as unknown as typeof IntersectionObserver;

const runErrors = createRunErrorStore();
const completed = () => {};
function RunActivityProbe({ onAnswered, liveApproval }: { onAnswered: () => void; liveApproval: boolean }) {
  const activity = useRunActivity(undefined, completed, onAnswered, liveApproval);
  return createElement("output", { "data-motion": activity.run ? runMotion(activity.run) : "idle", "data-awaiting-input": activity.waitingApproval });
}

function ActivityLines({ liveApproval, failure }: { liveApproval: boolean; failure?: string | undefined }) {
  const threadKey = useAuiState((state) => state.threadListItem.id);
  const error = useRunError(threadKey);
  const completion = useSyncExternalStore(subscribeRunCompletion, () => getRunCompletion("thread"));
  useEffect(() => {
    if (!failure) return;
    runErrors.report(threadKey, new Error(failure));
    return () => runErrors.clear(threadKey);
  }, [failure, threadKey]);
  return createElement(Fragment, null,
    createElement(ThreadActivity, { bot, threadId: "thread", waitingApproval: liveApproval, failed: !!error, completed: completion }),
    createElement(RunErrorNotice, { bot }),
  );
}

interface Props { parts?: ThreadAssistantMessagePart[]; running?: boolean; loading?: boolean; status?: "running" | "complete" | "incomplete" | "requires-action"; renderMessages?: boolean; userText?: string; noAssistant?: boolean; earlierParts?: ThreadAssistantMessagePart[]; finalParts?: ThreadAssistantMessagePart[]; previousParts?: ThreadAssistantMessagePart[]; onAnswered?: () => void; liveApproval?: boolean; failure?: string }
function Example({ parts = [], running = true, loading = false, status = "running", renderMessages, userText = "Request", noAssistant, earlierParts, finalParts, previousParts, onAnswered, liveApproval = false, failure }: Props) {
  const message: ThreadMessage = { id: "a", role: "assistant", content: parts, createdAt: new Date(0), status: status === "requires-action" ? { type: status, reason: "interrupt" } : status === "complete" ? { type: status, reason: "stop" } : status === "incomplete" ? { type: status, reason: "cancelled" } : { type: "running" }, metadata: { unstable_state: null, unstable_annotations: [], unstable_data: [], steps: [], custom: {} } };
  const user: ThreadMessage = { id: `user-${turn}`, role: "user", content: [{ type: "text", text: userText }], createdAt: new Date(0), attachments: [], metadata: { custom: {} } };
  const messages: ThreadMessage[] = [];
  if (previousParts) messages.push({ ...user, id: "previous-user" }, {
    ...message, id: "previous-assistant", content: previousParts, status: { type: "complete", reason: "stop" },
  });
  messages.push(user);
  if (earlierParts) messages.push({ ...message, id: "earlier", content: earlierParts });
  messages.push(message);
  if (finalParts) messages.push({ ...message, id: "final", content: finalParts });
  const runtime = useExternalStoreRuntime({ messages: noAssistant ? [] : messages, isRunning: running, isLoading: loading, convertMessage: (m) => m, onNew: async () => {} });
  const activity = createElement(ActivityLines, { liveApproval, failure });
  const transcript = createElement(ThreadReactionsProvider, {
    children: createElement(TranscriptPartsProvider, { waitingApproval: liveApproval, children: createElement(Fragment, null,
      createElement(ThreadPrimitive.Messages, { children: () => createElement(Message) }), activity,
    ) }),
  });
  return createElement(QueryClientProvider, { client: queries }, createElement(ChatBotProvider, {
    botId: "my-bot",
    children: createElement(AssistantRuntimeProvider, { runtime },
      createElement(RunErrorProvider, { store: runErrors, children: createElement(Fragment, null,
        renderMessages ? transcript : activity,
        onAnswered && createElement(RunActivityProbe, { onAnswered, liveApproval })) })),
  }));
}
const bot: Bot = { id: "00000000-0000-4000-8000-000000000001", name: "My bot", description: "", instructions: "", modelId: null, thinkingLevel: null, reasoningDisplay: "on",
  runtime: { kind: "cli", provider: null }, color: "#000000", avatar: null, pinned: false, lastActivityAt: null, lastMessagePreview: null,
  activity: { running: null, lastFailure: null, chats: [] }, unreadChats: 0, pendingApprovals: 0 };
const text = (value: string): ThreadAssistantMessagePart => ({ type: "text", text: value });
const tool = (extra: Partial<ToolCallMessagePart> = {}): ToolCallMessagePart => ({ type: "tool-call", toolCallId: "tool", toolName: "web_search", args: { query: "private query" }, argsText: '{"query":"private query"}', ...extra });
const render = async (props: Props) => { mounted = await mount(createElement(Example, props)); return mounted.container; };

test("renders an A2UI action turn as the button label without form data", async () => {
  const label = "Gửi Phản Hồi";
  const userText = JSON.stringify({
    type: "a2ui_action", surfaceId: "5fcededc-131c-495b-8965-63ed108461eb", revision: 2,
    componentId: "btn_submit", action: "submit_feedback", label, context: { feedback: "Private form value" },
  });
  const container = await render({ renderMessages: true, running: false, userText });
  expect(container.textContent).toBe(label);
});

test.each([
  '{"type":"a2ui_action","label":"Typed example"}',
  '{"type":"a2ui_action",',
])("renders ordinary user text literally when it is not an action envelope: %s", async (userText) => {
  const container = await render({ renderMessages: true, running: false, userText });
  expect(container.textContent).toBe(userText);
});

test("shimmers before output and keeps the avatar and timer beside a visible running tool", async () => {
  const container = await render({ noAssistant: true, renderMessages: true });
  const thinking = container.querySelector('[role="status"].tool-line-running')!;
  expect(thinking.textContent).toBe("Thinking");
  // The bot's avatar sits beside the line, in its thinking motion.
  expect(thinking.parentElement!.querySelector('[data-motion="thinking"]')).not.toBeNull();
  await mounted!.rerender(createElement(Example, { renderMessages: true, parts: [tool()] }));
  await settled(() => {});
  expect(container.querySelector('[data-run-status] [role="status"]')?.textContent).toBe("");
  expect(container.querySelector('[data-run-status] [data-motion="working"]')).not.toBeNull();
  expect(container.querySelector('[data-run-elapsed]')?.textContent).toMatch(/^\d+s$/);
  const line = container.querySelector('[data-tool="web_search"] summary')!;
  expect(line.querySelector(".tool-line-running")?.textContent).toBe("Searched the web");
  expect(line.textContent).toContain("private query");
  await settled(() => showTool?.(false));
  expect(container.querySelector('[data-run-status] [role="status"]')?.textContent).toBe("Searching the web");
});

test("an earlier turn's tools leave the current turn's Thinking line visible", async () => {
  const container = await render({ renderMessages: true, previousParts: [tool({ result: "Found it." })] });
  expect(container.querySelector('[data-tool="web_search"] summary')).not.toBeNull();
  expect(container.querySelector('[role="status"]')?.textContent).toBe("Thinking");
});

test.each([
  [ASK_USER_TOOL, "answered"],
  [CLAUDE_QUESTION_TOOL, "skipped"],
  [ASK_UI_TOOL, "answered"],
])("a running %s call with no result keeps run activity waiting until %s", async (toolName, status) => {
  const onAnswered = vi.fn();
  const question = tool({ toolName, toolCallId: "question", args: {}, argsText: "{}" });
  const props = { renderMessages: true, onAnswered, earlierParts: [tool({ result: "done" }), question], parts: [text("Choose a colour.")] };
  const container = await render(props);
  const waiting = () => container.querySelector("output")?.getAttribute("data-awaiting-input");

  expect(container.querySelector("output")?.getAttribute("data-motion")).toBe("waiting");
  expect(waiting()).toBe("true");

  await mounted!.rerender(createElement(Example, { ...props, earlierParts: [tool({ result: "done" }), { ...question, result: { status } }] }));
  expect(waiting()).toBe("false");
  expect(onAnswered).toHaveBeenCalledOnce();
});

test("the run activity waits for a live inbox approval even with no assistant interrupt status", async () => {
  const onAnswered = vi.fn();
  const props = { parts: [tool()], onAnswered, renderMessages: true };
  const container = await render({ ...props, liveApproval: true });
  expect(container.querySelector("output")?.getAttribute("data-awaiting-input")).toBe("true");
  await mounted!.rerender(createElement(Example, props));
  expect(container.querySelector("output")?.getAttribute("data-awaiting-input")).toBe("false");
  expect(onAnswered).toHaveBeenCalledOnce();
});
test("keeps an approval card outside the tool line disclosure", async () => {
  const done = tool({ toolName: PROVIDER_ACTIVITY_TOOL, args: { tool: "Bash", input: { command: "cat notes.md" } }, result: "notes" });
  const pending = tool({ toolName: RUN_AGENT_TOOL, toolCallId: "pending", approval: { id: "ask" } });
  const container = await render({ parts: [done, pending], running: false, status: "requires-action", renderMessages: true });
  const activity = container.querySelector<HTMLDetailsElement>(`details[data-tool="${PROVIDER_ACTIVITY_TOOL}"]`)!;
  const approve = button(container, "Approve");
  expect(approve.closest("details")).toBeNull();
  expect(approve.closest('section[data-state="waiting"]')).not.toBeNull();
  expect(activity.open).toBe(false);
  await click(activity.querySelector("summary")!);
  expect(activity.open).toBe(true);
  expect(activity.textContent).toContain("notes");
});
test.each([["html_render", "page"], ["ui_show", "visual"]])("a shown %s stays inline without its tool step, and a failed call keeps its step", async (name, noun) => {
  const parts: ThreadAssistantMessagePart[] = [
    tool({ result: "notes" }),
    tool({ toolCallId: "visual", toolName: name, result: "ready" }),
    { type: "data", name: A2UI_PART_NAME, data: { surfaceId: crypto.randomUUID(), runId: crypto.randomUUID(), tool: name, status: "building", progressTokens: 20 } },
  ];
  const container = await render({ parts, running: false, status: "complete", renderMessages: true });
  const visual = Array.from(container.querySelectorAll('[role="status"]')).find((node) => node.textContent === `Building ${noun}…`);
  expect(visual).toBeDefined();
  expect(visual?.closest("[hidden]")).toBeNull();
  expect(container.querySelector(`[data-tool="${name}"]`)).toBeNull();
  const failed = await render({ parts: [tool({ toolCallId: "visual", toolName: name, result: "invalid", isError: true })], running: false, status: "complete", renderMessages: true });
  expect(failed.querySelector(`[data-tool="${name}"]`)).not.toBeNull();
});
test("a visual placed by a marker shows between the parts of the answer, not where its tool ran", async () => {
  const surfaceId = crypto.randomUUID();
  const visual = { type: "data" as const, name: A2UI_PART_NAME, data: { surfaceId, runId: crypto.randomUUID(), tool: "html_render", status: "building", progressTokens: 20 } };
  const container = await render({
    parts: [tool({ toolCallId: "visual", toolName: "html_render", result: "ready" }), visual],
    finalParts: [text(`Intro part.\n[[visual:${surfaceId}]]\nNext part.`)],
    running: false, status: "complete", renderMessages: true,
  });
  const statuses = Array.from(container.querySelectorAll('[role="status"]')).filter((node) => node.textContent === "Building page…");
  expect(statuses).toHaveLength(1);
  const order = (a: Node, b: Node) => a.compareDocumentPosition(b) & Node.DOCUMENT_POSITION_FOLLOWING;
  const find = (value: string) => Array.from(container.querySelectorAll("p")).find((node) => node.textContent === value)!;
  expect(order(find("Intro part."), statuses[0]!)).toBeTruthy();
  expect(order(statuses[0]!, find("Next part."))).toBeTruthy();
  expect(container.textContent).not.toContain("[[visual:");
  const writeText = vi.fn(async () => {});
  Object.defineProperty(navigator, "clipboard", { value: { writeText }, configurable: true });
  const copies = container.querySelectorAll<HTMLButtonElement>('[aria-label="Copy message"]');
  await click(copies[copies.length - 1]!);
  expect(writeText).toHaveBeenCalledWith("Intro part.\nNext part.");
});
test("shows message actions only after the final assistant text after inline actions", async () => {
  const container = await render({
    earlierParts: [text("First, look up the data."), tool({ result: "one", toolCallId: "first" })],
    parts: [tool({ result: "two", toolCallId: "second" })], finalParts: [text("Final answer.")],
    running: false, status: "complete", renderMessages: true,
  });
  const actions = container.querySelectorAll('[aria-label="Copy message"]');
  expect(actions).toHaveLength(2);
  const walker = container.ownerDocument.createTreeWalker(container, 4);
  let answer = walker.nextNode();
  while (answer && answer.textContent !== "Final answer.") answer = walker.nextNode();
  expect(answer?.compareDocumentPosition(actions[1]!)).toBe(4);
});
test("hides while text arrives, shows the quiet gap, and removes the line when the run ends", async () => {
  const container = await render({ noAssistant: true });
  const line = () => container.querySelector("[data-run-status]");
  const label = () => line()?.querySelector('[role="status"]')?.textContent;

  // The mount helper schedules a task to settle React. Keep that task under fake timer control.
  vi.useFakeTimers();
  const update = async (props: Props) => {
    const rendering = mounted!.rerender(createElement(Example, props));
    await vi.advanceTimersByTimeAsync(0);
    await rendering;
  };
  await update({ parts: [text("A lead")] });
  expect(line()).toBeNull();
  await act(async () => vi.advanceTimersByTimeAsync(1000));
  await update({ parts: [text("A lead line.")] });
  await act(async () => vi.advanceTimersByTimeAsync(1499));
  expect(line()).toBeNull();
  await act(async () => vi.advanceTimersByTimeAsync(1));
  expect(label()).toBe("Working");
  expect(line()?.querySelector('[data-motion="working"]')).not.toBeNull();
  expect(line()?.querySelector('[data-run-elapsed]')?.getAttribute("aria-hidden")).toBe("true");
  await update({ running: false, parts: [text("A lead line.")] });
  expect(line()).toBeNull();
});

test("plays Done once without an elapsed timer, then hides while history settles", async () => {
  const container = await render({ noAssistant: true });
  const line = () => container.querySelector("[data-run-status]");
  vi.useFakeTimers();
  await act(async () => noteRunCompletionFrame("thread", "run", { type: "RUN_FINISHED" }));
  const done = line()?.querySelector('[data-motion="done"]');
  expect(done).toBeTruthy();
  expect(line()?.textContent).toBe("Done");
  expect(line()?.querySelector("[data-run-elapsed]")).toBeNull();
  await act(async () => vi.advanceTimersByTimeAsync(ONE_SHOT_MS.done - 1));
  await act(async () => noteRunCompletionFrame("thread", "run", { type: "RUN_FINISHED" }));
  expect(line()?.querySelector('[data-motion="done"]')).toBe(done);
  await act(async () => vi.advanceTimersByTimeAsync(1));
  expect(line()).toBeNull();
  expect(getRunCompletion("thread")?.playing).toBe(false);
  await act(async () => releaseRunCompletion("thread", "run"));
});

test("replaces the status avatar with the failed avatar in the run error notice", async () => {
  const container = await render({ noAssistant: true, failure: "Sample run error." });
  expect(container.querySelector("[data-run-status]")).toBeNull();
  expect(container.querySelector('[role="alert"] [data-motion="failed"]')).not.toBeNull();
});

test("keeps the status label with a static avatar under reduced motion", async () => {
  reduced = true;
  const container = await render({ noAssistant: true });
  const line = container.querySelector("[data-run-status]");
  expect(line?.querySelector('[data-motion="thinking"][data-static="true"]')).not.toBeNull();
  expect(line?.querySelector('[role="status"]')?.textContent).toBe("Thinking");
});

test.each([
  ["ui_show", "Preparing a visual"],
  ["run_command", "Running a command"],
  ["read_file", "Working with files"],
  ["web_search", "Searching the web"],
  ["browser_act", "Using the browser"],
  ["search_memories", "Checking memory"],
  ["send_message", "Messaging a bot"],
])("shows %s activity when its tool card is out of view", async (toolName, label) => {
  const container = await render({ parts: [tool({ toolName })] });
  expect(container.querySelector('[data-run-status] [role="status"]')?.textContent).toBe(label);
});

test("shows Waiting for you while the run needs approval or an answer", async () => {
  const container = await render({ liveApproval: true });
  const line = container.querySelector("[data-run-status]");
  expect(line?.querySelector('[role="status"]')?.textContent).toBe("Waiting for you");
  expect(line?.querySelector('[data-motion="waiting"]')).not.toBeNull();
  await mounted!.rerender(createElement(Example, { parts: [tool({ toolName: ASK_USER_TOOL })] }));
  expect(container.querySelector('[data-run-status] [role="status"]')?.textContent).toBe("Waiting for you");
});

test("says it waits for a worker when none is online before the run's first output", async () => {
  worker.ready = false;
  const container = await render({ noAssistant: true });
  // React Query publishes the answer in a later task; settle once more (a barrier, not a timed wait).
  await settled(() => {});
  expect(container.querySelector('[role="status"]')?.textContent).toBe("Waiting for a worker… Your message runs as soon as one is online.");
  await mounted!.rerender(createElement(Example, { parts: [text("Answer")] }));
  expect(container.textContent).toBe("");
});

test.each([
  ["update", "OwnBot is about to update. Your message runs right after."],
  ["backup", "OwnBot is making a backup. Your message runs right after."],
] as const)("shows the %s message while a turn is waiting", async (reason, message) => {
  worker.draining = reason;
  const container = await render({ noAssistant: true });
  await settled(() => {});
  expect(container.querySelector('[role="status"]')?.textContent).toBe(message);
  await mounted!.rerender(createElement(Example, { parts: [text("Answer")] }));
  expect(container.querySelector("[data-run-status]")).toBeNull();
});

test.each([false, true])("shows a provider retry before output or with an active tool line (%s)", async (activeTool) => {
  const container = await render(activeTool ? { renderMessages: true, parts: [tool()] } : { noAssistant: true });
  if (activeTool) expect(container.querySelector("[data-tool]")).not.toBeNull();
  await settled(() => noteProviderRetryFrame("thread", "run", { type: "CUSTOM", name: PROVIDER_RETRY_EVENT, value: { attempt: 2 } }));
  expect(container.querySelector('[role="status"]')?.textContent).toBe("Reconnecting to the provider… (attempt 2)");
  expect(container.querySelector('[data-run-status] [data-motion="rate-limited"]')).not.toBeNull();
  await settled(() => noteProviderRetryFrame("thread", "run", { type: activeTool ? "TOOL_CALL_RESULT" : "TEXT_MESSAGE_CONTENT" }));
  expect(container.textContent).not.toContain("Reconnecting");
});

test("isolates a throwing tool renderer from other messages and trace steps", async () => {
  const original = toolRenderers.Fallback;
  const renderer = vi.spyOn(toolRenderers, "Fallback").mockImplementation((part) => {
    if (part.toolName === "fetch_url") throw new Error("Fixture tool renderer failure");
    return original(part);
  });
  const errors = vi.spyOn(console, "error").mockImplementation(() => {});
  try {
    const container = await render({ renderMessages: true, running: false, status: "complete", parts: [
      tool({ toolName: "fetch_url", result: "Failed" }),
      tool({ toolCallId: "other", toolName: "mcp__notes__search_notes", result: "# Notes\n\n**Found it.**",
        timing: { startedAt: 0, completedAt: 1700 } }),
      text("The conversation continues."),
    ] });
    expect(container.textContent).toContain("could not be drawn. The rest of this conversation is unaffected.");
    expect(container.textContent).toContain("The conversation continues.");
    const other = container.querySelector<HTMLElement>('[data-tool="mcp__notes__search_notes"]')!;
    expect(other.querySelector("summary")?.textContent).toBe("▸Search notes");
    expect(other.textContent).not.toContain("2s");
    await click(other.querySelector("summary")!);
    expect(other.querySelector("h1")?.textContent).toBe("Notes");
    expect(other.querySelector("strong")?.textContent).toBe("Found it.");
    expect(button(other, "Copy input")).toBeTruthy();
    expect(button(other, "Copy result")).toBeTruthy();
  } finally {
    renderer.mockRestore();
    errors.mockRestore();
  }
});

test("shows a browser summary and keeps an approval outside the fold", async () => {
  const container = await render({ renderMessages: true, running: false, status: "complete", parts: [
    tool({ toolCallId: "visit", toolName: "browser_navigate", result: { ok: true, url: "https://example.test", title: "Example site" } }),
    tool({ toolCallId: "read", toolName: "browser_snapshot", result: { ok: false, reason: "Page closed" } }),
    tool({ toolCallId: "pending", toolName: "browser_act", approval: { id: "pending" } }),
  ] });
  const browser = container.querySelector("[data-browser-activity]")!;
  expect(browser.querySelector("summary")?.textContent).toMatch(/Browsed 1 page\s*·\s*1 issue/);
  expect(browser.querySelector("a")?.getAttribute("href")).toBe("https://example.test/");
  expect(browser.textContent).toContain("Page closed");
  const pending = container.querySelector('[data-tool="browser_act"]');
  expect(pending).not.toBeNull();
  expect(pending?.closest("details")).toBeNull();
});

test("shows the humanised MCP action and server on its own line", async () => {
  const container = await render({ renderMessages: true, parts: [tool({ toolName: "mcp__docs__search_pages" })] });
  const line = container.querySelector('[data-tool="mcp__docs__search_pages"] summary')!;
  expect(line.textContent).toBe("▸Search pagesdocs");
  expect(line.querySelector(".tool-line-running")).not.toBeNull();
  expect(line.querySelector('[data-tool-icon="plug"]')).not.toBeNull();
});

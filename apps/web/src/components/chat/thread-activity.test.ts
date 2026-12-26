import { afterEach, expect, test, vi } from "vitest";
import { createElement, Fragment } from "react";
import { AssistantRuntimeProvider, ThreadPrimitive, useExternalStoreRuntime, type ThreadMessage, type ThreadAssistantMessagePart, type ToolCallMessagePart } from "@assistant-ui/react";
import { button, click, mount, settled, type Mounted } from "../bots/connectors/test-dom";
import { QueryClient, QueryClientProvider } from "@tanstack/react-query";
import { A2UI_PART_NAME, ASK_UI_TOOL, ASK_USER_TOOL, CLAUDE_QUESTION_TOOL, PROVIDER_ACTIVITY_TOOL, PROVIDER_RETRY_EVENT, RUN_AGENT_TOOL } from "@ownbot/contracts";
import { clearProviderRetry, noteProviderRetryFrame } from "@ownbot/client-core";
import ThreadActivity from "./thread-activity";
import Message from "./message";
import { toolCards, TurnStepsProvider } from "./tool-card";
import { ThreadReactionsProvider } from "../reactions/thread-reactions";
import { ChatBotProvider } from "../../lib/chat/chat-bot";
import { createRunErrorStore, RunErrorProvider } from "../../lib/chat/run-errors";
import { useRunActivity } from "../../lib/chat/use-run-activity";

const worker = vi.hoisted(() => ({ ready: true, draining: undefined as "backup" | "update" | undefined }));
vi.mock("../../api/notifications", () => ({ workerStatus: async () => ({ ...worker, workers: worker.ready ? 1 : 0, queued: 1, unpublished: 0, pendingDeliveries: 0, uncertainDeliveries: 0 }) }));
vi.mock("../bots/bot-avatar", () => ({ Avatar: (props: { bot: { id: string }; motion: string; waiting?: boolean }) => createElement("span", {
  "data-avatar": props.bot.id, "data-motion": props.motion, "data-waiting": props.waiting ?? props.motion === "waiting",
}) }));
const bot = { id: "my-bot", color: "#112233", avatar: null };
globalThis.getComputedStyle = window.getComputedStyle.bind(window);
globalThis.requestAnimationFrame = (callback) => setTimeout(() => callback(0), 0) as unknown as number;
globalThis.cancelAnimationFrame = (id) => clearTimeout(id);

let mounted: Mounted | undefined;
let turn = 0;
afterEach(() => { mounted?.unmount(); mounted = undefined; worker.ready = true; worker.draining = undefined; turn++; });
const queries = new QueryClient({ defaultOptions: { queries: { retry: false } } });
afterEach(() => { queries.clear(); clearProviderRetry("thread", "run"); });

const runErrors = createRunErrorStore();
const completed = () => {};
function RunActivityProbe({ onAnswered, liveApproval }: { onAnswered: () => void; liveApproval: boolean }) {
  const activity = useRunActivity(completed, onAnswered, liveApproval);
  return createElement("output", { "data-phase": activity.phase, "data-awaiting-input": activity.waitingApproval });
}

interface Props { parts?: ThreadAssistantMessagePart[]; running?: boolean; loading?: boolean; status?: "running" | "complete" | "incomplete" | "requires-action"; renderMessages?: boolean; userText?: string; noAssistant?: boolean; earlierParts?: ThreadAssistantMessagePart[]; finalParts?: ThreadAssistantMessagePart[]; previousParts?: ThreadAssistantMessagePart[]; onAnswered?: () => void; liveApproval?: boolean }
function Example({ parts = [], running = true, loading = false, status = "running", renderMessages, userText = "Request", noAssistant, earlierParts, finalParts, previousParts, onAnswered, liveApproval = false }: Props) {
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
  const activity = createElement(ThreadActivity, { bot, threadId: "thread", waitingApproval: liveApproval });
  const transcript = createElement(ThreadReactionsProvider, {
    children: createElement(TurnStepsProvider, { bot, waitingApproval: liveApproval, children: createElement(Fragment, null,
      createElement(ThreadPrimitive.Messages, { children: () => createElement(Message) }), activity,
    ) }),
  });
  return createElement(QueryClientProvider, { client: queries }, createElement(ChatBotProvider, {
    botId: bot.id,
    children: createElement(AssistantRuntimeProvider, { runtime }, renderMessages ? transcript : activity,
      onAnswered && createElement(RunErrorProvider, { store: runErrors, children: createElement(RunActivityProbe, { onAnswered, liveApproval }) })),
  }));
}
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

test("shows the selected bot's thinking avatar before an assistant message exists", async () => {
  const container = await render({ noAssistant: true });
  expect(container.querySelector('[role="status"]')?.textContent).toBe("Thinking…"); expect(container.querySelector('[data-avatar="my-bot"]')?.getAttribute("data-motion")).toBe("thinking");
});
test("the thinking label uses the same type as the steps row title that replaces it", async () => {
  const container = await render({ noAssistant: true });
  const status = container.querySelector<HTMLElement>('[role="status"]')!;
  const label = [...status.querySelectorAll("span")].find((span) => span.textContent === "Thinking…")!;
  expect(status.classList.contains("text-sm")).toBe(true);
  expect(status.classList.contains("text-xs")).toBe(false);
  expect(label.classList.contains("font-medium")).toBe(true);
});

test("shows one thinking avatar and no steps row before the first step", async () => {
  const container = await render({ renderMessages: true });
  expect(container.querySelector('[role="status"]')?.textContent).toBe("Thinking…");
  expect(container.querySelectorAll('[data-avatar="my-bot"][data-motion="thinking"]')).toHaveLength(1);
  expect(container.querySelector("[data-turn-steps]")).toBeNull();
  expect(container.querySelector(".animate-pulse")).toBeNull();
});
test("a previous turn's steps leave the current turn's thinking avatar visible", async () => {
  const container = await render({ renderMessages: true, previousParts: [tool({ result: "Previous result" })] });
  const row = container.querySelector<HTMLElement>("[data-turn-steps]")!;
  expect(button(row, "Thought for 0s · 1 step")).toBeDefined();
  expect(row.querySelector("[data-avatar]")).toBeNull();
  expect(container.querySelector('[role="status"] [data-avatar="my-bot"][data-motion="thinking"]')).not.toBeNull();
  expect(container.querySelectorAll("[data-avatar]")).toHaveLength(1);
});
test("moves the only live avatar into the steps row and removes it on completion", async () => {
  vi.spyOn(Date, "now").mockReturnValue(2000);
  try {
    const container = await render({ renderMessages: true });
    const thought: ThreadAssistantMessagePart = { type: "reasoning", text: "**Plan**\nCheck the data." };
    await mounted!.rerender(createElement(Example, { renderMessages: true, parts: [thought] }));
    const row = container.querySelector<HTMLElement>("[data-turn-steps]")!;
    expect(button(row, "Working… Plan · 2s").querySelector('[aria-live="polite"]')?.textContent).toBe("Working… Plan");
    expect(row.querySelector('[data-avatar="my-bot"][data-motion="thinking"]')).not.toBeNull();
    expect(container.querySelectorAll("[data-avatar]")).toHaveLength(1);
    expect(container.textContent).not.toContain("Thinking…");

    await mounted!.rerender(createElement(Example, { renderMessages: true, parts: [thought, tool()] }));
    expect(button(row, "Working… Plan · 2s · 2 steps")).toBeDefined();
    expect(row.querySelector('[data-avatar="my-bot"][data-motion="working"]')).not.toBeNull();
    expect(container.querySelectorAll("[data-avatar]")).toHaveLength(1);
    expect(container.querySelector('[role="status"]')).toBeNull();

    await mounted!.rerender(createElement(Example, { renderMessages: true, parts: [thought, tool({ result: { hits: [] } })], running: false, status: "complete" }));
    expect(button(row, "Thought for 0s · 2 steps")).toBeDefined();
    expect(row.querySelector(".tabler-icon-brain")).not.toBeNull();
    expect(container.querySelector("[data-avatar]")).toBeNull();
  } finally {
    vi.restoreAllMocks();
  }
});

test.each([
  [ASK_USER_TOOL, "answered"],
  [CLAUDE_QUESTION_TOOL, "skipped"],
  [ASK_UI_TOOL, "answered"],
])("a running %s call with no result keeps the run and steps avatars waiting until %s", async (toolName, status) => {
  const onAnswered = vi.fn();
  const question = tool({ toolName, toolCallId: "question", args: {}, argsText: "{}" });
  const props = { renderMessages: true, onAnswered, earlierParts: [tool({ result: "done" }), question], parts: [text("Choose a colour.")] };
  const container = await render(props);
  const waiting = () => container.querySelector("output")?.getAttribute("data-awaiting-input");
  const avatar = () => container.querySelector("[data-turn-steps] [data-avatar]");

  expect(container.querySelector("output")?.getAttribute("data-phase")).toBe("streaming");
  expect(waiting()).toBe("true");
  expect(avatar()?.getAttribute("data-motion")).toBe("waiting");
  expect(avatar()?.getAttribute("data-waiting")).toBe("true");
  expect(container.querySelectorAll("[data-avatar]")).toHaveLength(1);

  await mounted!.rerender(createElement(Example, { ...props, earlierParts: [tool({ result: "done" }), { ...question, result: { status } }] }));
  expect(waiting()).toBe("false");
  expect(avatar()?.getAttribute("data-motion")).toBe("working");
  expect(onAnswered).toHaveBeenCalledOnce();
});

test("the run activity waits for a live inbox approval even with no assistant interrupt status", async () => {
  const onAnswered = vi.fn();
  const props = { parts: [tool()], onAnswered, renderMessages: true };
  const container = await render({ ...props, liveApproval: true });
  expect(container.querySelector("output")?.getAttribute("data-awaiting-input")).toBe("true");
  expect(container.querySelector('[data-turn-steps] [data-motion="waiting"]')).not.toBeNull();
  await mounted!.rerender(createElement(Example, props));
  expect(container.querySelector("output")?.getAttribute("data-awaiting-input")).toBe("false");
  expect(container.querySelector('[data-turn-steps] [data-motion="working"]')).not.toBeNull();
  expect(onAnswered).toHaveBeenCalledOnce();
});
test("ticks the working row without new steps, catches up on return, and stops on completion", async () => {
  vi.useFakeTimers({ toFake: ["Date", "setInterval", "clearInterval"] });
  vi.setSystemTime(2000);
  const visibility = vi.spyOn(document, "visibilityState", "get").mockReturnValue("visible");
  try {
    const thought: ThreadAssistantMessagePart = { type: "reasoning", text: "**Plan**\nCheck the data.", timing: { startedAt: 0 } };
    const container = await render({ renderMessages: true, parts: [thought] });
    const row = container.querySelector<HTMLElement>("[data-turn-steps]")!;
    expect(button(row, "Working… Plan · 2s")).toBeDefined();
    await settled(() => vi.advanceTimersByTime(1000));
    expect(button(row, "Working… Plan · 3s")).toBeDefined();

    await settled(() => {
      visibility.mockReturnValue("hidden");
      document.dispatchEvent(new window.Event("visibilitychange"));
      // Simulate time passing while the browser suspends timer callbacks.
      vi.setSystemTime(141_000);
      visibility.mockReturnValue("visible");
      document.dispatchEvent(new window.Event("visibilitychange"));
    });
    expect(button(row, "Working… Plan · 2m 21s")).toBeDefined();
    await settled(() => vi.advanceTimersByTime(1000));
    expect(button(row, "Working… Plan · 2m 22s")).toBeDefined();

    const complete = { ...thought, timing: { startedAt: 0, completedAt: 142_000 } };
    await mounted!.rerender(createElement(Example, { renderMessages: true, parts: [complete], running: false, status: "complete" }));
    expect(vi.getTimerCount()).toBe(0);
    await settled(() => vi.advanceTimersByTime(2000));
    expect(button(row, "Thought for 2m 22s")).toBeDefined();
  } finally {
    visibility.mockRestore();
    vi.useRealTimers();
  }
});
test("keeps the working avatar and search label for an inline tool without a steps row", async () => {
  const parts = [text("Checking the data."), tool({ approval: { id: "ask", approved: true } })];
  const container = await render({ renderMessages: true, parts });
  expect(container.querySelector("[data-turn-steps]")).toBeNull();
  expect(container.querySelector('[role="status"]')?.textContent).toBe('Searching the web for "private query"…');
  expect(container.querySelector('[data-motion="working"]')).not.toBeNull();
});
test("shows the live label of a native provider command with a shell wrapper", async () => {
  const args = { tool: "Bash", input: { command: "/bin/bash -lc 'ls /workspace'" } };
  const container = await render({ parts: [tool({ toolName: PROVIDER_ACTIVITY_TOOL, args, argsText: JSON.stringify(args) })] });
  expect(container.textContent).toBe("Looking through the folder /workspace…");
});
test("one steps row holds finished tools from separate assistant messages", async () => {
  const first = tool({ result: "notes", toolCallId: "first" });
  const second = tool({ result: "other", toolCallId: "second" });
  const container = await render({ earlierParts: [first], parts: [second], running: false, status: "complete", renderMessages: true });
  expect(container.querySelectorAll("[data-turn-steps]")).toHaveLength(1);
  const panel = container.querySelector("[data-turn-steps-panel]")!;
  expect(panel.hasAttribute("hidden")).toBe(true);
  await click(button(container, "Thought for 0s · 2 steps"));
  expect(panel.hasAttribute("hidden")).toBe(false);
  expect(panel.querySelectorAll('[data-tool="web_search"]')).toHaveLength(2);
  expect(panel.textContent).toMatch(/notes.*other/);
});
test("counts a reasoning block and a tool call once across assistant messages", async () => {
  const thought: ThreadAssistantMessagePart = { type: "reasoning", text: "Check the data.", providerMetadata: { agui: { reasoningId: "tool" } } };
  const live = [thought, tool()];
  const final = [thought, tool({ result: "notes" })];
  const container = await render({ earlierParts: live, parts: final, renderMessages: true });
  expect(container.querySelector("[data-turn-steps] button")?.textContent).toMatch(/ · 2 steps$/);
  await mounted!.rerender(createElement(Example, { parts: final, running: false, status: "complete", renderMessages: true }));
  expect(button(container, "Thought for 0s · 2 steps")).toBeDefined();
});
test("a finished turn with only an answer has no steps row", async () => {
  const container = await render({ parts: [text("Answer")], running: false, status: "complete", renderMessages: true });
  expect(container.querySelector("[data-turn-steps]")).toBeNull();
  expect(container.textContent).toContain("Answer");
});
test("a pending provider approval stays visible outside the closed steps row", async () => {
  const done = tool({ toolName: PROVIDER_ACTIVITY_TOOL, args: { tool: "Bash", input: { command: "cat notes.md" } }, result: "notes" });
  const pending = tool({ toolName: RUN_AGENT_TOOL, toolCallId: "pending", approval: { id: "ask" } });
  const container = await render({ parts: [done, pending], running: false, status: "requires-action", renderMessages: true });
  const panel = container.querySelector("[data-turn-steps-panel]")!;
  const approve = button(container, "Approve");
  expect(panel.hasAttribute("hidden")).toBe(true);
  expect(panel.contains(approve)).toBe(false);
  expect(approve.closest("[hidden]")).toBeNull();
  await click(button(container, "Waiting for you… · 2 steps"));
  const activity = panel.querySelector<HTMLElement>(`[data-tool="${PROVIDER_ACTIVITY_TOOL}"]`)!;
  await click(button(activity, "Reading the file notes.md…"));
  expect(activity.textContent).toContain("notes");
});
test.each([["html_render", "page"], ["ui_show", "visual"]])("a shown %s stays inline without its tool step, and a failed call keeps its step", async (name, noun) => {
  const parts: ThreadAssistantMessagePart[] = [
    tool({ result: "notes" }),
    tool({ toolCallId: "visual", toolName: name, result: "ready" }),
    { type: "data", name: A2UI_PART_NAME, data: { surfaceId: crypto.randomUUID(), runId: crypto.randomUUID(), tool: name, status: "building", progressTokens: 20 } },
  ];
  const container = await render({ parts, running: false, status: "complete", renderMessages: true });
  const panel = container.querySelector("[data-turn-steps-panel]")!;
  const visual = Array.from(container.querySelectorAll('[role="status"]')).find((node) => node.textContent === `Building ${noun}…`);
  expect(visual).toBeDefined();
  expect(visual?.closest("[hidden]")).toBeNull();
  expect(panel.querySelector(`[data-tool="${name}"]`)).toBeNull();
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
test("shows message actions only after the final assistant text when steps are open", async () => {
  const container = await render({
    earlierParts: [text("First, look up the data."), tool({ result: "one", toolCallId: "first" })],
    parts: [tool({ result: "two", toolCallId: "second" })], finalParts: [text("Final answer.")],
    running: false, status: "complete", renderMessages: true,
  });
  await click(button(container, "Thought for 0s · 2 steps"));
  const actions = container.querySelectorAll('[aria-label="Copy message"]');
  expect(actions).toHaveLength(2);
  const walker = container.ownerDocument.createTreeWalker(container, 4);
  let answer = walker.nextNode();
  while (answer && answer.textContent !== "Final answer.") answer = walker.nextNode();
  expect(answer?.compareDocumentPosition(actions[1]!)).toBe(4);
});
test("text streaming uses working and completion removes the activity", async () => {
  const container = await render({ parts: [text("Answer")] }); expect(container.textContent).toBe("Writing…");
  await mounted!.rerender(createElement(Example, { parts: [text("Answer")], running: false, status: "complete" })); expect(container.textContent).toBe("");
});
test("formats a tool action from its real name", async () => {
  const container = await render({ parts: [text("Checking payments."), tool({ toolName: "list_payment_methods" })] });
  expect(container.textContent).toBe("Listing payment methods…");
});
test.each(["complete", "incomplete"] as const)("does not animate historical or stopped %s messages", async (status) => {
  const container = await render({ status, running: false, parts: [tool()] }); expect(container.querySelector('[role="status"]')).toBeNull();
});
test("loading history has no avatar, then a suspended approval shows Waiting", async () => {
  const container = await render({ loading: true, running: false }); expect(container.querySelector('[data-avatar]')).toBeNull();
  await mounted!.rerender(createElement(Example, { running: false, status: "requires-action", parts: [tool({ approval: { id: "ask" } })] }));
  expect(container.querySelector('[data-avatar][data-waiting="true"]')).not.toBeNull();
});
test("a run resumed while history loads still shows the running avatar", async () => {
  const container = await render({ loading: true, parts: [text("Answer")] });
  expect(container.querySelector('[data-avatar]')).not.toBeNull();
});
test("says it waits for a worker when none is online before the run's first output", async () => {
  worker.ready = false;
  const container = await render({ noAssistant: true });
  // React Query publishes the answer in a later task; settle once more (a barrier, not a timed wait).
  await settled(() => {});
  expect(container.querySelector('[role="status"]')?.textContent).toBe("Waiting for a worker… Your message runs as soon as one is online.");
  await mounted!.rerender(createElement(Example, { parts: [text("Answer")] }));
  expect(container.textContent).toBe("Writing…");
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
  expect(container.querySelector('[role="status"]')?.textContent).toBe("Writing…");
});

test.each([false, true])("shows a provider retry before output or with an active steps row (steps: %s)", async (steps) => {
  const container = await render(steps ? { renderMessages: true, parts: [tool()] } : { noAssistant: true });
  if (steps) expect(container.querySelector("[data-turn-steps]")).not.toBeNull();
  await settled(() => noteProviderRetryFrame("thread", "run", { type: "CUSTOM", name: PROVIDER_RETRY_EVENT, value: { attempt: 2 } }));
  expect(container.querySelector('[role="status"]')?.textContent).toBe("Reconnecting to the provider… (attempt 2)");
  await settled(() => noteProviderRetryFrame("thread", "run", { type: steps ? "TOOL_CALL_RESULT" : "TEXT_MESSAGE_CONTENT" }));
  expect(container.textContent).not.toContain("Reconnecting");
});

test("isolates a throwing tool renderer from other messages and trace steps", async () => {
  const renderer = vi.spyOn(toolCards.by_name, "fetch_url").mockImplementation(() => {
    throw new Error("Fixture tool renderer failure");
  });
  const errors = vi.spyOn(console, "error").mockImplementation(() => {});
  try {
    const container = await render({ renderMessages: true, running: false, status: "complete", parts: [
      tool({ toolName: "fetch_url", result: "Failed" }),
      tool({ toolCallId: "other", toolName: "mcp__notes__search_notes", result: "# Notes\n\n**Found it.**",
        timing: { startedAt: 0, completedAt: 1700 } }),
      text("The conversation continues."),
    ] });
    await click(button(container, "Thought for 2s · 2 steps"));
    expect(container.textContent).toContain("could not be drawn. The rest of this conversation is unaffected.");
    expect(container.textContent).toContain("The conversation continues.");
    const other = container.querySelector<HTMLElement>('[data-tool="mcp__notes__search_notes"]')!;
    expect(other.querySelector('[data-slot="trace-title"]')?.textContent).toBe("Search notes");
    expect(other.textContent).toContain("2s");
    await click(other.querySelector("button")!);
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
  expect(browser.querySelector("summary")?.textContent).toContain("Browsed 1 page · 1 issue");
  expect(browser.querySelector("a")?.getAttribute("href")).toBe("https://example.test/");
  expect(browser.textContent).toContain("Page closed");
  const pending = container.querySelector('[data-tool="browser_act"]');
  expect(pending).not.toBeNull();
  expect(pending?.closest("[data-turn-steps-panel]")).toBeNull();
});

test("shows the humanised MCP action in the live status", async () => {
  const container = await render({ parts: [tool({ toolName: "mcp__notes__search_notes" })] });
  const status = container.querySelector('[role="status"]')!;
  expect(status.textContent).toBe("Search notes");
  expect(status.querySelector(".tool-line-running")).not.toBeNull();
});

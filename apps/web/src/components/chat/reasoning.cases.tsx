import { afterEach, expect, test, vi } from "vitest";
import { AssistantRuntimeProvider, ThreadPrimitive, useAuiState, useExternalStoreRuntime, type AssistantRuntime } from "@assistant-ui/react";
import { useAgUiRuntime } from "@assistant-ui/react-ag-ui";
import { MessageByIndexProvider } from "@assistant-ui/core/react";
import type { ThreadAssistantMessagePart, ThreadMessage } from "@assistant-ui/core";
import { mount, button, click, settled, type Mounted } from "../bots/connectors/test-dom";
import { ChatBotProvider } from "../../lib/chat/chat-bot";
import { reasoningTitle } from "./reasoning";
import { ToolParts, TurnStepsProvider } from "./tool-card";
import { clearLiveReasoning, createReasoningVisibilityNormalizer, noteReasoningFrame, reasoningFlags } from "@ownbot/client-core";
import { toThreadMessages } from "@ownbot/client-core";
import { foldResumeEvents } from "@ownbot/client-core";
import type { BaseEvent } from "@ag-ui/client";
import type { ThreadHistoryMessage } from "@ownbot/contracts";
import { createBotAgent } from "../../lib/chat/bot-agent";

globalThis.getComputedStyle = window.getComputedStyle.bind(window);
globalThis.MutationObserver = window.MutationObserver;
globalThis.requestAnimationFrame = (callback) => setTimeout(() => callback(0), 0) as unknown as number;
globalThis.cancelAnimationFrame = (id) => clearTimeout(id);

let mounted: Mounted | undefined;
let turn = 0;
afterEach(() => { mounted?.unmount(); mounted = undefined; clearLiveReasoning("thread"); vi.restoreAllMocks(); turn++; });

function App({ parts, running = false }: { parts: readonly ThreadAssistantMessagePart[]; running?: boolean }) {
  const message: ThreadMessage = { id: `reasoning-${turn}`, role: "assistant", createdAt: new Date(1000), content: parts,
    status: running ? { type: "running" } : { type: "complete", reason: "unknown" },
    metadata: { unstable_state: null, unstable_annotations: [], unstable_data: [], steps: [], custom: {} } };
  const runtime = useExternalStoreRuntime({ messages: [message], isRunning: running, convertMessage: (m) => m, onNew: async () => {} });
  return <AssistantRuntimeProvider runtime={runtime}>
    <ChatBotProvider botId="bot">
      <TurnStepsProvider><MessageByIndexProvider index={0}><ToolParts Text={({ text }) => <p>{text}</p>} /></MessageByIndexProvider></TurnStepsProvider>
    </ChatBotProvider>
  </AssistantRuntimeProvider>;
}

const thought = (text = "**Plan**\nInspect the data.", completedAt?: number): ThreadAssistantMessagePart => ({ type: "reasoning", text, timing: { startedAt: 1000, ...(completedAt !== undefined ? { completedAt } : {}) } });

test("streaming title becomes a timed collapsed disclosure on completion", async () => {
  vi.spyOn(Date, "now").mockReturnValue(3000);
  mounted = await mount(<App parts={[thought()]} running />);
  const trigger = button(mounted.container, "Working… Plan · 2s");
  expect(trigger.getAttribute("aria-expanded")).toBe("false");
  await click(trigger);
  expect(trigger.getAttribute("aria-expanded")).toBe("true");
  await mounted.rerender(<App parts={[thought(undefined, 3500)]} />);
  expect(button(mounted.container, "Thought for 3s").getAttribute("aria-expanded")).toBe("false");
});

test("live reasoning reveals text gradually in the open steps panel", async () => {
  vi.spyOn(Date, "now").mockReturnValue(3000);
  const clock = vi.spyOn(performance, "now").mockReturnValue(0);
  const text = "Inspect the data before choosing the next step.";
  mounted = await mount(<App parts={[thought(text)]} running />);
  await click(button(mounted.container, "Working… · 2s"));
  const panel = mounted.container.querySelector("[data-turn-steps-panel]")!;
  expect(panel.textContent).toBe("");
  await settled(() => clock.mockReturnValue(25));
  expect(panel.textContent).toBe("Inspe");
  await settled(() => clock.mockReturnValue(500));
  expect(panel.textContent).toBe(text);
});

test("the steps panel scrolls in a bounded height and follows new steps until the reader scrolls up", async () => {
  vi.spyOn(Date, "now").mockReturnValue(3000);
  const clock = vi.spyOn(performance, "now").mockReturnValue(0);
  mounted = await mount(<App parts={[thought("Inspect the data before choosing the next step.")]} running />);
  const panel = mounted.container.querySelector<HTMLElement>("[data-turn-steps-panel]")!;
  expect(panel.classList.contains("max-h-80")).toBe(true);
  expect(panel.classList.contains("overflow-y-auto")).toBe(true);
  let top = 0;
  let height = 400;
  Object.defineProperty(panel, "scrollHeight", { configurable: true, get: () => height });
  Object.defineProperty(panel, "clientHeight", { configurable: true, get: () => 100 });
  Object.defineProperty(panel, "scrollTop", { configurable: true, get: () => top, set: (value: number) => { top = value; } });
  await click(button(mounted.container, "Working… · 2s"));
  expect(top).toBe(400);
  height = 600;
  await settled(() => clock.mockReturnValue(25));
  expect(top).toBe(600);
  top = 0;
  panel.dispatchEvent(new window.Event("scroll"));
  height = 800;
  await settled(() => clock.mockReturnValue(500));
  expect(top).toBe(0);
});

test("a live subagent moves outside Thought and keeps its nested reasoning", async () => {
  vi.spyOn(Date, "now").mockReturnValue(3000);
  const call = { type: "tool-call", toolCallId: "c", toolName: "task", args: {}, argsText: "" } as const;
  mounted = await mount(<App running parts={[thought("plain"), call]} />);
  const opener = button(mounted.container, "Working… · 2s · 2 steps");
  await click(opener);
  opener.focus();
  await mounted.rerender(<App running parts={[thought("plain"), { ...call, messages: [{
    id: "s", role: "assistant", content: [thought("nested", 2000)], createdAt: new Date(1000),
    status: { type: "complete", reason: "unknown" },
    metadata: { unstable_state: null, unstable_annotations: [], unstable_data: [], steps: [], custom: { agui: { name: "web_researcher", description: "Read this source" } } },
  }] }, thought("after")] } />);
  const nested = mounted.container.querySelector<HTMLElement>('[data-subagent="Web researcher"]')!;
  expect(nested.closest("[data-turn-steps]")).toBeNull();
  expect(mounted.container.querySelectorAll("[data-turn-steps]")).toHaveLength(3); // Two groups and the child's mounted group.
  expect(document.activeElement).toBe(opener);
  expect(opener.getAttribute("aria-expanded")).toBe("true");
  expect(nested.querySelector("button")?.getAttribute("aria-expanded")).toBe("false");
  await click(nested.querySelector("button")!);
  await click(button(nested, "Thought for 1s"));
  expect(nested.textContent).toContain("nested");
});

test.each([
  ["plain text", undefined], ["intro\n## Latest title ##\nmore", "Latest title"],
  ["__Title__\n**Later**", "Title"], ["\u0060\u0060\u0060\n# Code\n\u0060\u0060\u0060\n# Actual\n", "Actual"],
  ["**a** and **b**\n", undefined], ["**Plan**", undefined], ["# Partial", undefined], ["intro\n**Done** \n**Next", "Done"],
])("extracts a safe heading or bold title from %s", (text, expected) => { expect(reasoningTitle(text)).toBe(expected); });

test("one steps row shows the latest title and opens thoughts and tools in order above the answer", async () => {
  vi.spyOn(Date, "now").mockReturnValue(4000);
  mounted = await mount(<App parts={[thought("# First\nInitial thought", 2000), { type: "tool-call", toolCallId: "c", toolName: "lookup", args: {}, argsText: "", result: "found" }, thought("# Latest\nNext thought", 3000), { type: "text", text: "answer" }]} running />);
  const { container } = mounted;
  const rows = container.querySelectorAll("[data-turn-steps]");
  expect(rows).toHaveLength(1);
  const trigger = button(container, "Working… Latest · 3s · 3 steps");
  const panel = container.querySelector("[data-turn-steps-panel]")!;
  expect(panel.hasAttribute("hidden")).toBe(true);
  await click(trigger);
  expect(panel.hasAttribute("hidden")).toBe(false);
  expect(panel.id).toBe(trigger.getAttribute("aria-controls"));
  expect(panel.getAttribute("aria-labelledby")).toBe(trigger.id);
  expect(panel.textContent).toMatch(/Initial thought.*lookup.*Next thought/s);
  expect(rows[0]?.closest('[data-slot="trace-arriving"]')?.nextElementSibling?.textContent).toBe("answer");
});

test("keeps three steps when a streamed tool call finalizes as an inline approval", async () => {
  vi.spyOn(Date, "now").mockReturnValue(16000);
  const frames = [
    { type: "REASONING_MESSAGE_START", messageId: "plan", timestamp: 1000 },
    { type: "REASONING_MESSAGE_CONTENT", messageId: "plan", delta: "Check the ledger." },
    { type: "REASONING_MESSAGE_END", messageId: "plan", timestamp: 12000 },
    { type: "TOOL_CALL_START", toolCallId: "summary", toolCallName: "summarize_expenses" },
    { type: "TOOL_CALL_RESULT", toolCallId: "summary", messageId: "summary-result", content: "Found an expense" },
    { type: "TOOL_CALL_START", toolCallId: "removal", toolCallName: "remove_expense" },
  ] as BaseEvent[];
  mounted = await mount(<App parts={foldResumeEvents(frames).content ?? []} running />);
  button(mounted.container, "Working… · 15s · 3 steps");

  const base = { createdAt: new Date(1000).toISOString(), runId: "run", reactions: [] };
  const rows: ThreadHistoryMessage[] = [
    { ...base, id: "plan", parentId: null, role: "reasoning", content: "Check the ledger.", reasoning: { startedAt: 1000, endedAt: 12000, spanId: "plan", truncated: false, interrupted: false } },
    { ...base, id: "calls", parentId: "plan", role: "assistant", content: "", toolCalls: [
      { id: "summary", type: "function", function: { name: "summarize_expenses", arguments: "{}" } },
      { id: "removal", type: "function", function: { name: "remove_expense", arguments: "{}" } },
    ], interrupts: [{ id: "approval", reason: "tool_call", toolCallId: "removal", metadata: { ownbot: { kind: "remote_approval" } } }] },
    { ...base, id: "summary-result", parentId: "calls", role: "tool", toolCallId: "summary", content: "Found an expense" },
  ];
  const [replay] = toThreadMessages(rows, "summary-result").messages;
  if (replay?.message.role !== "assistant") throw new Error("Expected an assistant message in history");
  await mounted.rerender(<App parts={replay.message.content} />);

  const removal = mounted.container.querySelector('[data-tool="remove_expense"]');
  expect(removal?.closest("[data-turn-steps-panel]")).toBeNull();
  expect(mounted.container.querySelector("[data-turn-steps] button")?.textContent).toBe("Thought for 11s · 3 steps");
});

test("interrupted and truncated metadata survive live and replay", async () => {
  const frames = [
    { type: "REASONING_MESSAGE_START", messageId: "r", timestamp: 1000 },
    { type: "REASONING_MESSAGE_CONTENT", messageId: "r", delta: "thought" },
    { type: "REASONING_MESSAGE_END", messageId: "r", timestamp: 2000, metadata: { ownbot: { interrupted: true, truncated: true } } },
  ] as BaseEvent[];
  noteReasoningFrame("thread", "run", frames[2]!);
  expect(reasoningFlags({ type: "reasoning", text: "", providerMetadata: { agui: { reasoningId: "r" } } }, "thread")).toEqual({ interrupted: true, truncated: true });
  const live = foldResumeEvents(frames).content ?? [];
  mounted = await mount(<App parts={live} />);
  await click(button(mounted.container, "Stopped thinking"));
  expect(mounted.container.textContent).toContain("truncated");
  const before = mounted.container.textContent;
  const replay = toThreadMessages([{ id: "r", parentId: null, role: "reasoning", content: "thought", reasoning: { interrupted: true, truncated: true, startedAt: 1000, endedAt: 2000, spanId: "r" }, createdAt: new Date(0).toISOString(), reactions: [] }], "r");
  await mounted.rerender(<App parts={replay.messages[0]!.message.content as ThreadAssistantMessagePart[]} />);
  expect(mounted.container.textContent).toBe(before);
});

test("untrusted markdown cannot inject HTML or javascript links", async () => {
  mounted = await mount(<App parts={[thought('<img src=x onerror="alert(1)">\n<script>alert(1)</script>\n\n[bad](javascript:alert(1))\n[good](https://example.com)', 2000)]} />);
  await click(button(mounted.container, "Thought for 1s"));
  expect(mounted.container.querySelector("img, script")).toBeNull();
  expect(mounted.container.querySelector('a[href^="javascript:"]')).toBeNull();
  expect(mounted.container.querySelector("a")?.getAttribute("rel")).toBe("noopener noreferrer");
});

test("native disclosure button supports Enter and Space", async () => {
  mounted = await mount(<App parts={[thought("text", 2000)]} />);
  const trigger = button(mounted.container, "Thought for 1s");
  expect(trigger.type).toBe("button");
  for (const key of ["Enter", " "]) {
    await settled(() => {
      trigger.dispatchEvent(new window.KeyboardEvent("keydown", { key, bubbles: true }));
      trigger.click();
      trigger.dispatchEvent(new window.KeyboardEvent("keyup", { key, bubbles: true }));
    });
    expect(trigger.getAttribute("aria-expanded")).toBe(key === "Enter" ? "true" : "false");
  }
});

test("completed empty truncated blocks stay visible without adding stored reasoning text", async () => {
  const normalize = createReasoningVisibilityNormalizer();
  // Its own reasoning id: an earlier test leaves block "r" remembered open.
  const frames = [
    { type: "REASONING_MESSAGE_START", messageId: "r-empty", timestamp: 1000 },
    { type: "REASONING_MESSAGE_END", messageId: "r-empty", timestamp: 2000, metadata: { ownbot: { truncated: true } } },
  ] as BaseEvent[];
  const visible = frames.flatMap(normalize);
  expect(visible[1]).toMatchObject({ type: "REASONING_MESSAGE_CONTENT", delta: "\u200B" });
  expect(frames).toHaveLength(2);
  mounted = await mount(<App parts={foldResumeEvents(visible).content ?? []} />);
  await click(button(mounted.container, "Thought for 1s"));
  expect(mounted.container.textContent).toContain("truncated");
});

test("whitespace-only blocks are empty in live, replay and reconnect; leading whitespace stays once text follows", () => {
  const normalize = createReasoningVisibilityNormalizer();
  const frames = [
    { type: "REASONING_MESSAGE_START", messageId: "w", timestamp: 1000 },
    { type: "REASONING_MESSAGE_CONTENT", messageId: "w", delta: " \n " },
    { type: "REASONING_MESSAGE_END", messageId: "w", timestamp: 2000 },
    { type: "REASONING_MESSAGE_START", messageId: "t", timestamp: 3000 },
    { type: "REASONING_MESSAGE_CONTENT", messageId: "t", delta: "  " },
    { type: "REASONING_MESSAGE_CONTENT", messageId: "t", delta: "real" },
    { type: "REASONING_MESSAGE_END", messageId: "t", timestamp: 4000 },
  ] as BaseEvent[];
  const deltas = frames.flatMap(normalize).filter((f) => f.type === "REASONING_MESSAGE_CONTENT").map((f) => (f as BaseEvent & { delta: string }).delta);
  expect(deltas).toEqual(["​", "  real"]);
  expect((foldResumeEvents(frames).content ?? []).map((p) => p.type === "reasoning" && p.text)).toEqual(["​", "  real"]);
  const replay = toThreadMessages([{ id: "w", parentId: null, role: "reasoning", content: " \n ", reasoning: { interrupted: false, truncated: false, startedAt: 1000, endedAt: 2000, spanId: "w" }, createdAt: new Date(0).toISOString(), reactions: [] }], "w");
  expect(replay.messages[0]!.message.content).toMatchObject([{ type: "reasoning", text: "​", timing: { startedAt: 1000, completedAt: 2000 } }]);
});

test("a reasoning row without its reasoning fields is an empty block, never assistant text", () => {
  const replay = toThreadMessages([{ id: "r", parentId: null, role: "reasoning", content: "hidden thought", createdAt: new Date(0).toISOString(), reactions: [] }], "r");
  expect(replay.messages[0]!.message.content).toEqual([{ type: "reasoning", text: "​", providerMetadata: { agui: { reasoningId: "r" } } }]);
});

test("images in reasoning are links, never loaded", async () => {
  mounted = await mount(<App parts={[thought("![chart](https://example.com/x.png) ![bad](javascript:alert(1))", 2000)]} />);
  await click(button(mounted.container, "Thought for 1s"));
  expect(mounted.container.querySelector("img")).toBeNull();
  const link = [...mounted.container.querySelectorAll("a")].find((a) => a.textContent === "chart");
  expect(link?.getAttribute("href")).toBe("https://example.com/x.png");
  expect(link?.getAttribute("rel")).toBe("noopener noreferrer");
  expect(mounted.container.querySelector(String.raw`a[href^="javascript:"]`)).toBeNull();
});

test("the working label is announced", async () => {
  mounted = await mount(<App parts={[thought()]} running />);
  expect(mounted.container.querySelector("[aria-live=polite]")?.textContent).toBe("Working… Plan");
});

test("an opened turn stays open when its parts are replaced by an import", async () => {
  const block = (text: string): ThreadAssistantMessagePart => ({ type: "reasoning", text, timing: { startedAt: 1000, completedAt: 2000 }, providerMetadata: { agui: { reasoningId: "kept" } } });
  mounted = await mount(<App parts={[block("live text")]} />);
  await click(button(mounted.container, "Thought for 1s"));
  mounted.unmount();
  mounted = await mount(<App parts={[block("imported text")]} />);
  expect(button(mounted.container, "Thought for 1s").getAttribute("aria-expanded")).toBe("true");
  expect(mounted.container.textContent).toContain("imported text");
});

test("a card posted days after a turn does not stretch its thinking time", async () => {
  const metadata = { unstable_state: null, unstable_annotations: [], unstable_data: [], steps: [], custom: {} };
  const status = { type: "complete", reason: "unknown" } as const;
  const messages: ThreadMessage[] = [
    { id: `welcome-${turn}`, role: "assistant", createdAt: new Date(1000), status, metadata,
      content: [{ type: "reasoning", text: "Plan the welcome.", timing: { startedAt: 1000, completedAt: 24_000 } }, { type: "text", text: "Hello" }] },
    { id: `draft-${turn}`, role: "assistant", createdAt: new Date(5 * 24 * 60 * 60_000), status, metadata,
      content: [{ type: "text", text: "Draft skill" }] },
  ];
  function Thread() {
    const runtime = useExternalStoreRuntime({ messages, isRunning: false, convertMessage: (m) => m, onNew: async () => {} });
    return <AssistantRuntimeProvider runtime={runtime}>
      <ChatBotProvider botId="bot">
        <TurnStepsProvider><MessageByIndexProvider index={0}><ToolParts Text={({ text }) => <p>{text}</p>} /></MessageByIndexProvider></TurnStepsProvider>
      </ChatBotProvider>
    </AssistantRuntimeProvider>;
  }
  mounted = await mount(<Thread />);
  expect(mounted.container.querySelector("[data-turn-steps] button")?.textContent).toBe("Thought for 23s");
});

const subagentHistoryRows = (): ThreadHistoryMessage[] => [{
  id: "parent", parentId: null, role: "assistant", content: "", reactions: [], createdAt: new Date(1000).toISOString(),
  toolCalls: [{ id: "task", type: "function", function: { name: "dispatch", arguments: "{}" } }],
  subagents: [
    { subagentRunId: "b", name: "document_reader", parentToolCallId: "task", status: "completed",
      description: "Review this paper\nPay attention to methods", result: "**Reviewed.**" },
    { subagentRunId: "a", name: "fact_checker", parentToolCallId: "task", status: "failed",
      description: "Verify the claim" },
  ],
}];

function subagentCallFrames(): object[] {
  return [
    { type: "TOOL_CALL_START", toolCallId: "task", toolCallName: "dispatch", parentMessageId: "parent" },
    { type: "TOOL_CALL_ARGS", toolCallId: "task", delta: "{}" },
    { type: "TOOL_CALL_END", toolCallId: "task" },
  ];
}

function AssistantParts() {
  const role = useAuiState((state) => state.message.role);
  return role === "assistant" ? <ToolParts Text={({ text }) => <p>{text}</p>} /> : null;
}

async function liveSubagents(frames: object[], ending: object = {}) {
  let runtime: AssistantRuntime;
  let finish!: () => void;
  const finished = new Promise<void>((resolve) => { finish = resolve; });
  const requests: object[] = [];
  const threadId = crypto.randomUUID();
  const previous = globalThis.fetch;
  globalThis.fetch = async (_input, init) => {
    const body = JSON.parse(String(init?.body));
    requests.push(body);
    const ids = { runId: body.runId as string, threadId };
    const events = [{ type: "RUN_STARTED", ...ids }, ...(requests.length === 1 ? frames : []),
      { type: "RUN_FINISHED", ...ids, ...(requests.length === 1 ? ending : {}) }];
    return new Response(events.map((event) => `data: ${JSON.stringify(event)}\n\n`).join(""), {
      headers: { "content-type": "text/event-stream" },
    });
  };
  const restore = () => { globalThis.fetch = previous; };
  const agent = createBotAgent({ botId: "bot", resolveThreadId: async () => threadId, onRunEnd: async () => finish() });
  function Live() {
    runtime = useAgUiRuntime({ agent });
    return <AssistantRuntimeProvider runtime={runtime}><ChatBotProvider botId="bot">
      <TurnStepsProvider><ThreadPrimitive.Messages>{() => <AssistantParts />}</ThreadPrimitive.Messages></TurnStepsProvider>
    </ChatBotProvider></AssistantRuntimeProvider>;
  }
  try {
    mounted = await mount(<Live />);
    await settled(() => runtime.thread.append("Research this"));
    await finished;
    await settled(() => {});
    return { container: mounted.container, restore, requests };
  } catch (error) {
    restore();
    throw error;
  }
}

test("parallel subagent cards match live, reconnect and history, including a child with no message rows", async () => {
  const [holder] = subagentHistoryRows();
  const [reader, checker] = holder!.subagents!;
  const frames = [
    ...subagentCallFrames(),
    { type: "SUBAGENT_STARTED", subagentRunId: reader!.subagentRunId, description: reader!.description, name: reader!.name, parentToolCallId: "task" },
    { type: "SUBAGENT_STARTED", subagentRunId: checker!.subagentRunId, description: checker!.description, name: checker!.name, parentToolCallId: "task" },
    { type: "SUBAGENT_ERROR", subagentRunId: "a", message: "The check failed." },
    { type: "SUBAGENT_FINISHED", subagentRunId: "b", result: reader!.result },
  ];
  const summary = (container: HTMLElement) => [...container.querySelectorAll("[data-subagent]")].map((card) => [
    card.querySelector("button")?.textContent,
    card.getAttribute("data-state"),
    card.querySelector("button")?.getAttribute("aria-expanded"),
  ]);
  const expected = [["Document readerReview this paperDone", "done", "false"], ["Fact checkerVerify the claimFailed", "failed", "false"]];
  const live = await liveSubagents(frames);
  try {
    expect(summary(live.container)).toEqual(expected);
    const card = live.container.querySelector('[data-subagent="Document reader"]')!;
    await click(card.querySelector("button")!);
    expect(card.textContent).toContain("Pay attention to methods");
    expect(card.querySelector("strong")?.textContent).toBe("Reviewed.");
  } finally {
    live.restore();
  }

  const reconnect = foldResumeEvents([...frames, { type: "RUN_FINISHED" }] as BaseEvent[]);
  const history = toThreadMessages([holder!], "parent").messages[0]!.message;
  for (const parts of [reconnect.content, history.content]) {
    mounted!.unmount();
    mounted = await mount(<App parts={parts as ThreadAssistantMessagePart[]} />);
    expect(summary(mounted.container)).toEqual(expected);
    const card = mounted.container.querySelector('[data-subagent="Document reader"]')!;
    await click(card.querySelector("button")!);
    expect(card.querySelector("strong")?.textContent).toBe("Reviewed.");
    expect(card.textContent).toContain("Pay attention to methods");
    expect(card.textContent).not.toContain("{}");
  }
});

test("a live subagent opens for a nested approval and submits it through the real thread", async () => {
  const id = crypto.randomUUID();
  const frames = [
    ...subagentCallFrames(),
    { type: "SUBAGENT_STARTED", subagentRunId: "checker", name: "fact_checker", parentToolCallId: "task" },
    { type: "TOOL_CALL_START", subagentRunId: "checker", toolCallId: "nested", toolCallName: "read_page", parentMessageId: "work" },
    { type: "TOOL_CALL_ARGS", subagentRunId: "checker", toolCallId: "nested", delta: "{}" },
    { type: "TOOL_CALL_END", subagentRunId: "checker", toolCallId: "nested" },
    { type: "SUBAGENT_FINISHED", subagentRunId: "checker", outcome: { type: "suspended", interruptIds: [id] } },
  ];
  const live = await liveSubagents(frames, { outcome: { type: "interrupt", interrupts: [{
    id, reason: "tool_call", toolCallId: "nested", subagentRunId: "checker",
    metadata: { ownbot: { kind: "remote_approval", subagentRunId: "checker", parentToolCallId: "task" } },
  }] } });
  try {
    const card = live.container.querySelector<HTMLElement>('[data-subagent="Fact checker"]')!;
    expect(card.querySelector("button")?.getAttribute("aria-expanded")).toBe("true");
    await click(button(card, "Approve"));
    expect(live.requests[1]).toMatchObject({ resume: [{ interruptId: id, status: "resolved", payload: { approved: true } }] });
  } finally {
    live.restore();
  }
});

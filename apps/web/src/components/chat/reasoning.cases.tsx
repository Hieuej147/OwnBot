import { afterEach, expect, test, vi } from "vitest";
import { AssistantRuntimeProvider, ThreadPrimitive, useAuiState, useExternalStoreRuntime, type AssistantRuntime } from "@assistant-ui/react";
import { useAgUiRuntime } from "@assistant-ui/react-ag-ui";
import { MessageByIndexProvider } from "@assistant-ui/core/react";
import type { ThreadAssistantMessagePart, ThreadMessage } from "@assistant-ui/core";
import { mount, button, click, settled, type Mounted } from "../bots/connectors/test-dom";
import { ChatBotProvider } from "../../lib/chat/chat-bot";
import { ToolParts, TranscriptPartsProvider } from "./tool-card";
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
      <TranscriptPartsProvider><MessageByIndexProvider index={0}><ToolParts Text={({ text }) => <p>{text}</p>} /></MessageByIndexProvider></TranscriptPartsProvider>
    </ChatBotProvider>
  </AssistantRuntimeProvider>;
}

const thought = (text = "**Plan**\nInspect the data.", completedAt?: number): ThreadAssistantMessagePart => ({ type: "reasoning", text, timing: { startedAt: 1000, ...(completedAt !== undefined ? { completedAt } : {}) } });

function disclosure(container: ParentNode, label: string) {
  const summary = Array.from(container.querySelectorAll<HTMLElement>("summary")).find((row) => row.textContent === `▸${label}`);
  expect(summary).toBeDefined();
  return summary!;
}

test("shows a shimmering reasoning line while thinking, then a timed collapsed disclosure", async () => {
  mounted = await mount(<App parts={[thought()]} running />);
  const row = mounted.container.querySelector<HTMLDetailsElement>("[data-reasoning]")!;
  expect(row.open).toBe(false);
  expect(row.querySelector("summary .tool-line-running")?.textContent).toBe("Thinking");
  await mounted.rerender(<App parts={[thought("Inspect the data.", 4000)]} />);
  const summary = disclosure(mounted.container, "Thought for 3s");
  expect(row.open).toBe(false);
  await click(summary);
  expect(row.open).toBe(true);
  expect(row.querySelector("p")?.textContent).toBe("Inspect the data.");
});

test("keeps reasoning and tools between the text parts in event order", async () => {
  mounted = await mount(<App parts={[
    { type: "text", text: "First paragraph." },
    thought("Inspect the data.", 2000),
    { type: "tool-call", toolName: "read_file", toolCallId: "read", args: { path: "/workspace/notes.md" },
      argsText: '{"path":"/workspace/notes.md"}', result: "Sample notes." },
    { type: "text", text: "Second paragraph." },
  ]} />);
  expect([...mounted.container.querySelectorAll("p, summary")].filter((item) => !item.closest("details") || item.tagName === "SUMMARY")
    .map((item) => item.textContent)).toEqual(["First paragraph.", "▸Thought for 1s", "▸Read a file/workspace/notes.md", "Second paragraph."]);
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
  await click(disclosure(mounted.container, "Stopped thinking"));
  expect(mounted.container.textContent).toContain("truncated");
  const before = mounted.container.textContent;
  const replay = toThreadMessages([{ id: "r", parentId: null, role: "reasoning", content: "thought", reasoning: { interrupted: true, truncated: true, startedAt: 1000, endedAt: 2000, spanId: "r" }, createdAt: new Date(0).toISOString(), reactions: [] }], "r");
  await mounted.rerender(<App parts={replay.messages[0]!.message.content as ThreadAssistantMessagePart[]} />);
  expect(mounted.container.textContent).toBe(before);
});

test("untrusted markdown cannot inject HTML or javascript links", async () => {
  mounted = await mount(<App parts={[thought('<img src=x onerror="alert(1)">\n<script>alert(1)</script>\n\n[bad](javascript:alert(1))\n[good](https://example.com)', 2000)]} />);
  await click(disclosure(mounted.container, "Thought for 1s"));
  expect(mounted.container.querySelector("img, script")).toBeNull();
  expect(mounted.container.querySelector('a[href^="javascript:"]')).toBeNull();
  expect(mounted.container.querySelector("a")?.getAttribute("rel")).toBe("noopener noreferrer");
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
  await click(disclosure(mounted.container, "Thought for 1s"));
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
  await click(disclosure(mounted.container, "Thought for 1s"));
  expect(mounted.container.querySelector("img")).toBeNull();
  const link = [...mounted.container.querySelectorAll("a")].find((a) => a.textContent === "chart");
  expect(link?.getAttribute("href")).toBe("https://example.com/x.png");
  expect(link?.getAttribute("rel")).toBe("noopener noreferrer");
  expect(mounted.container.querySelector(String.raw`a[href^="javascript:"]`)).toBeNull();
});

test("an opened line stays open as its reasoning text updates", async () => {
  mounted = await mount(<App parts={[thought("Live text", 2000)]} />);
  await click(disclosure(mounted.container, "Thought for 1s"));
  await mounted.rerender(<App parts={[thought("Updated text", 2000)]} />);
  expect(mounted.container.querySelector<HTMLDetailsElement>("[data-reasoning]")?.open).toBe(true);
  expect(mounted.container.textContent).toContain("Updated text");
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
        <TranscriptPartsProvider><MessageByIndexProvider index={0}><ToolParts Text={({ text }) => <p>{text}</p>} /></MessageByIndexProvider></TranscriptPartsProvider>
      </ChatBotProvider>
    </AssistantRuntimeProvider>;
  }
  mounted = await mount(<Thread />);
  expect(mounted.container.querySelector("[data-reasoning] summary")?.textContent).toBe("▸Thought for 23s");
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
      <TranscriptPartsProvider><ThreadPrimitive.Messages>{() => <AssistantParts />}</ThreadPrimitive.Messages></TranscriptPartsProvider>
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
    card.querySelector("summary")?.textContent,
    card.getAttribute("data-state"),
    card.hasAttribute("open"),
  ]);
  const expected = [["▸Document readerReview this paper", "done", false], ["▸Fact checker, didn't workVerify the claim", "failed", false]];
  const live = await liveSubagents(frames);
  try {
    expect(summary(live.container)).toEqual(expected);
    const card = live.container.querySelector('[data-subagent="Document reader"]')!;
    await click(card.querySelector("summary")!);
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
    await click(card.querySelector("summary")!);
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
    expect(card.hasAttribute("open")).toBe(true);
    await click(button(card, "Approve"));
    expect(live.requests[1]).toMatchObject({ resume: [{ interruptId: id, status: "resolved", payload: { approved: true } }] });
  } finally {
    live.restore();
  }
});

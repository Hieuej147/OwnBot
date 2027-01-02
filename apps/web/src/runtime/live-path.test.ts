import { createElement } from "react";
import { act } from "react";
import { afterEach, expect, test, vi } from "vitest";
import { ThreadPrimitive, type AssistantRuntime } from "@assistant-ui/react";
import { useAgUiRuntime } from "@assistant-ui/react-ag-ui";
import type { ThreadAssistantMessagePart, ThreadMessage } from "@assistant-ui/core";
import { A2UI_ACTIVITY, A2UI_CATALOG, A2UI_PART_NAME, A2UI_PREVIEW_ACTIVITY, PROVIDER_ACTIVITY_TOOL, richUiSurfaceHeader, type A2uiSurface, type ThreadHistoryMessage, type ThreadHistoryResponse } from "@ownbot/contracts";
import type { BaseEvent } from "@ag-ui/client";
import { mount, settled, type Mounted } from "../components/bots/connectors/test-dom";
import { QueryClient, QueryClientProvider } from "@tanstack/react-query";
import { configureApiClient } from "../api/client";
import { createBotAgent } from "../lib/chat/bot-agent";
import { createRunErrorStore } from "../lib/chat/run-errors";
import { clearLiveSteered, noteSteeredFrame } from "../lib/chat/live-steered";
import { clearActiveRun, setActiveRun } from "../lib/chat/active-run";
import { foldResumeEvents, queryKeys, toThreadMessages } from "@ownbot/client-core";
import { clearLiveReasoning, reasoningFlags } from "@ownbot/client-core";
import ChatWorkspace from "../components/chat/chat-workspace";
import Message from "../components/chat/message";
import LiveSteered from "../components/chat/live-steered";
import ContextTimeline from "../components/chat/context-dividers";
import { ThreadReactionsProvider } from "../components/reactions/thread-reactions";
import { A2uiSurfacePart } from "../components/chat/a2ui-surface";
import SurfaceContent from "../components/chat/a2ui-content";
import Chat from "../components/chat/chat";
import { createMemoryRouter, MemoryRouter, RouterProvider } from "react-router-dom";
import type { Bot } from "../lib/bots/types";
import * as historyAdapter from "./history-adapter";

const threadId = "00000000-0000-4000-8000-000000000001";
let mounted: Mounted | undefined;
let restore: ReturnType<typeof configureApiClient> | undefined;
afterEach(() => {
  mounted?.unmount();
  mounted = undefined;
  if (restore) configureApiClient(restore);
  vi.unstubAllGlobals();
  clearLiveReasoning(threadId);
  clearLiveSteered(threadId);
});

test("an open idle chat refreshes queued and settled bot messages from history", async () => {
  const queries = new QueryClient({ defaultOptions: { queries: { retry: false } } });
  const botId = "00000000-0000-4000-8000-000000000002";
  const date = new Date(0).toISOString();
  const thread = { id: threadId, botId, title: "Bot inbox", createdAt: date, updatedAt: date, archivedAt: null };
  let history: ThreadHistoryResponse = { messages: [], headId: null, activeRun: null };
  const request = vi.fn(async (input: string | URL | Request) => {
    const path = new URL(String(input), "http://localhost").pathname;
    if (path.endsWith("/messages")) return Response.json(history);
    if (path.endsWith("/threads")) return Response.json({ threads: [thread] });
    if (path.endsWith(threadId)) return Response.json({ thread });
    return new Response(null, { status: 404 });
  });
  restore = configureApiClient({ fetch: request });
  mounted = await mount(createElement(QueryClientProvider, { client: queries },
    createElement(ChatWorkspace, { botId, initialThreadId: threadId,
      children: createElement(ThreadReactionsProvider, {
        children: [
          createElement(MemoryRouter, { key: "timeline" }, createElement(ContextTimeline, { threadId })),
          createElement(LiveSteered, { key: "live" }),
        ],
      }),
    }),
  ));
  const origin = { deliveryId: crypto.randomUUID(), senderBotId: crypto.randomUUID(), senderName: "Researcher", expectsReply: false, replyToMessageId: crypto.randomUUID() };
  history = { ...history, mailbox: [{ ...origin, direction: "inbound", status: "queued", text: "Found the results.", createdAt: date, discardReason: null, recipientBotId: crypto.randomUUID(), recipientName: "Builder", progress: "asked" }] };
  await settled(() => queries.invalidateQueries({ queryKey: queryKeys.threadMessages(threadId) }));
  await vi.waitFor(() => expect(mounted!.container.textContent).toContain("From Researcher · Queued"));
  await settled(() => noteSteeredFrame(threadId, "run", {
    type: "CUSTOM", name: "ownbot.steered",
    value: { messageId: "result", deliveryId: origin.deliveryId, botMessage: origin, text: "5 + 5 = **10**" },
  }));
  expect(mounted.container.querySelector("[data-live-steered] strong")?.textContent).toBe("10");
  history = {
    activeRun: null, headId: "result",
    messages: [{ id: "result", parentId: null, role: "user", content: "5 + 5 = **10**", botMessage: origin, createdAt: date, reactions: [] }],
  };
  await settled(() => queries.invalidateQueries({ queryKey: queryKeys.threadMessages(threadId) }));
  await vi.waitFor(() => expect(mounted!.container.querySelector("[data-live-steered]")).toBeNull());
  expect(mounted.container.textContent).toContain("Reply from Researcher");
  expect(mounted.container.querySelector("strong")?.textContent).toBe("10");
  expect(mounted.container.textContent).not.toContain("Queued");
  queries.clear();
});

test("the composer stays locked until the chat on the page has opened", async () => {
  const queries = new QueryClient({ defaultOptions: { queries: { retry: false } } });
  const bot = { id: crypto.randomUUID(), name: "Atlas", description: "", busyMessageMode: null, runtime: { kind: "cli", provider: null } } as Bot;
  const date = new Date(0).toISOString();
  const thread = { id: threadId, botId: bot.id, title: "Bot inbox", createdAt: date, updatedAt: date, archivedAt: null };
  let open = () => {};
  const observer = class { observe() {} unobserve() {} disconnect() {} };
  for (const name of ["ResizeObserver", "MutationObserver", "IntersectionObserver"]) vi.stubGlobal(name, observer);
  vi.stubGlobal("matchMedia", () => ({ matches: false, addEventListener() {}, removeEventListener() {} }));
  window.matchMedia = globalThis.matchMedia;
  vi.stubGlobal("requestAnimationFrame", () => 0);
  vi.stubGlobal("cancelAnimationFrame", () => {});
  const opened = new Promise<void>((resolve) => { open = resolve; });
  const router = createMemoryRouter([{ path: "*", element: createElement(Chat, { bot, motion: "idle", threadId }) }]);
  restore = configureApiClient({ fetch: async (input) => {
    const path = new URL(String(input), "http://localhost").pathname;
    if (path.endsWith("/messages")) return Response.json({ messages: [], headId: null, activeRun: null });
    if (path.endsWith("/threads")) return Response.json({ threads: [] });
    if (path.endsWith(threadId)) { await opened; return Response.json({ thread }); }
    return new Response(null, { status: 404 });
  } });
  mounted = await mount(createElement(QueryClientProvider, { client: queries },
    createElement(ChatWorkspace, { botId: bot.id, initialThreadId: threadId,
      children: createElement(RouterProvider, { router }) })));
  const box = () => mounted!.container.querySelector<HTMLTextAreaElement>('textarea[aria-label="Message"]');
  const send = () => mounted!.container.querySelector<HTMLButtonElement>('button[aria-label="Send message"]');
  expect(box()?.readOnly).toBe(true);
  expect(send()?.disabled).toBe(true);
  await settled(open);
  await vi.waitFor(() => expect(box()?.readOnly).toBe(false));
  expect(send()?.disabled).toBe(false);
  queries.clear();
});

test("polling an unchanged head with an off-branch visual does not convert or import history again", async () => {
  const queries = new QueryClient({ defaultOptions: { queries: { retry: false } } });
  const botId = crypto.randomUUID();
  const date = new Date(0).toISOString();
  const thread = { id: threadId, botId, title: "Bot inbox", createdAt: date, updatedAt: date, archivedAt: null };
  const surface = testSurface("OwnBotStats", { title: "Off-branch stats", items: [{ label: "Orders", value: "18" }] });
  const base = { createdAt: date, reactions: [] };
  const history: ThreadHistoryResponse = { headId: "answer", messages: [
    { ...base, id: "question", parentId: null, role: "user", content: "What happened?" },
    { ...base, id: "answer", parentId: "question", role: "assistant", content: "The selected answer." },
    { ...base, id: surface.anchorMessageId, parentId: "question", role: "assistant", content: "Another branch.", surfaces: [surface],
      toolCalls: [{ id: surface.toolCallId, type: "function", function: { name: "ui_show", arguments: '{"template":"stats"}' } }] },
  ] };
  restore = configureApiClient({ fetch: async (input) => {
    const path = new URL(String(input), "http://localhost").pathname;
    if (path.endsWith("/messages")) return Response.json(history);
    if (path.endsWith("/threads")) return Response.json({ threads: [thread] });
    if (path.endsWith(threadId)) return Response.json({ thread });
    return new Response(null, { status: 404 });
  } });
  const convert = vi.spyOn(historyAdapter, "historyRepository");
  try {
    mounted = await mount(createElement(QueryClientProvider, { client: queries },
      createElement(ChatWorkspace, { botId, initialThreadId: threadId,
        children: createElement(ThreadReactionsProvider, { children: createElement(ThreadPrimitive.Messages, { children: () => createElement(Message) }) }),
      })));
    await vi.waitFor(() => expect(mounted!.container.textContent).toContain("The selected answer."));
    convert.mockClear();
    await settled(() => queries.setQueryData(queryKeys.threadMessages(threadId), history, { updatedAt: Date.now() + 1000 }));
    expect(convert).not.toHaveBeenCalled();
  } finally {
    convert.mockRestore();
    queries.clear();
  }
});

/** The parts a person sees for the run, in order, with what the reasoning card reads from them. */
function visible(messages: readonly ThreadMessage[]) {
  return messages.flatMap((message) => (message.role === "assistant" ? message.content : [])).map((part: ThreadAssistantMessagePart) =>
    part.type === "reasoning"
      ? { type: part.type, text: part.text, timing: part.timing, flags: reasoningFlags(part, threadId) }
      : part.type === "text" ? { type: part.type, text: part.text }
        : part.type === "tool-call" ? { type: part.type, result: part.result }
          : part.type === "data" && part.name === A2UI_PART_NAME ? { type: part.type, data: part.data } : { type: part.type });
}

function testSurface(component: string, data: object, version = "v0.9", catalogRevision = 1): A2uiSurface {
  const surfaceId = crypto.randomUUID();
  return {
    surfaceId, catalogId: A2UI_CATALOG, schemaVersion: "0.9.1", catalogRevision, revision: 1,
    anchorMessageId: crypto.randomUUID(), toolCallId: crypto.randomUUID(),
    botName: "Atlas", summary: "Text fallback only.",
    a2ui_operations: [
      { version, createSurface: { surfaceId, catalogId: A2UI_CATALOG } },
      { version, updateComponents: { surfaceId, components: [{ id: "root", component, data: { path: "/data" } }] } },
      { version, updateDataModel: { surfaceId, path: "/", value: { data } } },
    ],
  };
}

test.each([["Video", "video"], ["AudioPlayer", "audio"]] as const)("renders %s with explicit playback controls", async (component, tag) => {
  const surface = testSurface(component, {});
  const url = `https://media.example.test/${tag}`;
  surface.a2ui_operations[1] = { version: "v0.9", updateComponents: {
    surfaceId: surface.surfaceId, components: [{ id: "root", component, url }],
  } };
  // Clients play only the host's stored copy, never the remote URL.
  const artifactId = crypto.randomUUID();
  surface.resolvedMedia = [{ kind: tag, url, artifactId }];
  mounted = await mount(createElement(SurfaceContent, { surface }));
  const player = mounted.container.querySelector(tag);
  expect(player?.getAttribute("src")).toBe(`/api/artifacts/${artifactId}/content?inline=1`);
  expect(player?.hasAttribute("controls")).toBe(true);
  expect(player?.hasAttribute("autoplay")).toBe(false);
  expect(player?.getAttribute("preload")).toBe("none");
});

test("the building slot becomes a rendered surface and a removal clears it", async () => {
  const surface = testSurface("OwnBotStats", { title: "Orders", items: [{ label: "Online", value: "18" }] });
  const { anchorMessageId: _anchor, toolCallId: _call, ...previewSurface } = surface;
  const preview = { surfaceId: surface.surfaceId, runId: crypto.randomUUID(),
    status: "building", tool: "ui_show", progressTokens: 20 };
  mounted = await mount(createElement(A2uiSurfacePart, { data: preview }));
  const slot = mounted.container.firstElementChild;
  expect(mounted.container.querySelector('[role="status"]')?.textContent).toContain("Building visual");
  expect(mounted.container.textContent).toContain("20");
  await mounted.rerender(createElement(A2uiSurfacePart, { data: { surfaceId: surface.surfaceId, runId: preview.runId,
    tool: "ui_show", status: "retrying" } }));
  expect(mounted.container.querySelector('[role="status"]')?.textContent).toContain("Retrying visual");
  expect(mounted.container.firstElementChild).toBe(slot);
  await mounted.rerender(createElement(A2uiSurfacePart, { data: { ...preview, surface: previewSurface } }));
  // The lazy import may suspend. A status or a complete card occupies the slot on that render.
  expect(mounted.container.textContent).toMatch(/Building visual|Online/);
  await settled(async () => { await import("../components/chat/a2ui-content"); });
  expect(mounted.container.textContent).toContain("Online");
  await mounted.rerender(createElement(A2uiSurfacePart, { data: surface }));
  expect(mounted.container.textContent).toContain("Online");
  expect(mounted.container.firstElementChild).toBe(slot);
  await mounted.rerender(createElement(A2uiSurfacePart, { data: { surfaceId: surface.surfaceId, runId: preview.runId, status: "removed" } }));
  expect(mounted.container.textContent).toBe("");
});

test("an HTML preview renders accessible progress without an iframe and disappears on disconnect", async () => {
  const runId = crypto.randomUUID();
  setActiveRun(threadId, runId);
  try {
    mounted = await mount(createElement(A2uiSurfacePart, { threadId, data: { surfaceId: crypto.randomUUID(), runId,
      status: "building", tool: "html_render", progressTokens: 180 } }));
    expect(mounted.container.querySelector('[role="status"]')?.textContent).toBe("Building page…");
    expect(mounted.container.textContent).toContain("about 180 tokens");
    expect(mounted.container.querySelector('[data-slot="visual-sketch"]')).not.toBeNull();
    expect(mounted.container.querySelector("iframe")).toBeNull();
    expect(mounted.container.querySelector("[srcdoc]")).toBeNull();
    await settled(() => clearActiveRun(threadId, runId));
    expect(mounted.container.textContent).toBe("");
  } finally {
    clearActiveRun(threadId, runId);
  }
});

test("live and resume replace preview activity by its stable id and exclude it from the next prompt", async () => {
  const surface = testSurface("OwnBotStats", { title: "Totals", items: [{ label: "Orders", value: "18" }] });
  const abandoned = crypto.randomUUID();
  const frames = (runId: string) => {
    const preview = (surfaceId: string) => ({
      type: "ACTIVITY_SNAPSHOT", activityType: A2UI_PREVIEW_ACTIVITY, messageId: surfaceId, replace: true,
      content: { surfaceId, runId, status: "building", tool: "ui_show", progressTokens: 20 },
    });
    return [
      { type: "RUN_STARTED", threadId, runId },
      preview(surface.surfaceId),
      preview(surface.surfaceId),
      preview(abandoned),
      { type: "ACTIVITY_DELTA", activityType: A2UI_PREVIEW_ACTIVITY, messageId: abandoned,
        patch: [{ op: "replace", path: "", value: { status: "removed", surfaceId: abandoned, runId } }] },
      { type: "ACTIVITY_SNAPSHOT", activityType: A2UI_ACTIVITY, messageId: surface.surfaceId, replace: true, content: surface },
      { type: "RUN_FINISHED", threadId, runId },
    ];
  };
  const warnings: unknown[] = [];
  vi.stubEnv("SUPPRESS_TRANSFORMATION_WARNINGS", "");
  const enforceWarning = vi.spyOn(console, "warn").mockImplementation((message) => { warnings.push(message); });
  const { atCompletion, requests } = await playLive(frames, true).finally(() => {
    enforceWarning.mockRestore();
    vi.unstubAllEnvs();
  });
  expect(warnings.join(" ")).not.toContain("'/patch' on ACTIVITY_SNAPSHOT");
  expect(atCompletion.filter((part) => part.type === "data")).toEqual([
    { type: "data", data: surface },
    { type: "data", data: { status: "removed", surfaceId: abandoned, runId: requests[0]!.runId } },
  ]);
  expect(foldResumeEvents(frames(requests[0]!.runId) as BaseEvent[]).content).toEqual([
    { type: "data", name: A2UI_PART_NAME, data: surface },
  ]);
  expect(JSON.stringify(requests[1])).not.toMatch(/ownbot\.surface|progressTokens|a2ui_operations/);
});

test.each(["ui_show", "html_render"])("a %s snapshot occupies the same position in live, resume, and projected history", async (tool) => {
  const runId = crypto.randomUUID();
  const surface = tool === "ui_show" ? testSurface("OwnBotChart", {
    title: "Orders", kind: "line", series: ["Orders"],
    points: Array.from({ length: 5000 }, (_, index) => ({ label: `Day ${index + 1}`, values: [index] })),
  })
    : { surfaceId: crypto.randomUUID(), anchorMessageId: crypto.randomUUID(), toolCallId: crypto.randomUUID(),
      revision: 1, botName: "Atlas", summary: "Text fallback only.", htmlPage: { title: "Calculator", height: 300 } };
  const { surfaceId, anchorMessageId, toolCallId } = surface;
  const argsText = tool === "ui_show" ? '{"template":"chart"}' : "{}";
  const receipt = { surfaceId, revision: 1 };
  const resultId = crypto.randomUUID();
  const snapshot = { type: "ACTIVITY_SNAPSHOT", activityType: A2UI_ACTIVITY, messageId: surfaceId, replace: true, content: surface };
  const frames = [
    { type: "RUN_STARTED", threadId, runId },
    { type: "TEXT_MESSAGE_START", messageId: "before", role: "assistant" },
    { type: "TEXT_MESSAGE_CONTENT", messageId: "before", delta: "Before" },
    { type: "TEXT_MESSAGE_END", messageId: "before" },
    { type: "TOOL_CALL_START", toolCallId, toolCallName: tool, parentMessageId: anchorMessageId },
    { type: "TOOL_CALL_ARGS", toolCallId, delta: argsText },
    { type: "TOOL_CALL_END", toolCallId },
    { type: "TOOL_CALL_RESULT", toolCallId, messageId: resultId, content: JSON.stringify(receipt), role: "tool" },
    snapshot,
    snapshot,
    { type: "TEXT_MESSAGE_START", messageId: "after", role: "assistant" },
    { type: "TEXT_MESSAGE_CONTENT", messageId: "after", delta: "After" },
    { type: "TEXT_MESSAGE_END", messageId: "after" },
    { type: "RUN_FINISHED", threadId, runId },
  ];
  const { atCompletion, requests } = await playLive(frames, true);
  const base = { createdAt: new Date(0).toISOString(), runId, reactions: [] };
  const header = richUiSurfaceHeader(surface);
  const rows: ThreadHistoryMessage[] = [
    { ...base, id: "before", parentId: null, role: "assistant", content: "Before" },
    { ...base, id: anchorMessageId, parentId: "before", role: "assistant", content: "", surfaces: [header, header],
      toolCalls: [{ id: toolCallId, type: "function", function: { name: tool, arguments: argsText } }] },
    { ...base, id: resultId, parentId: anchorMessageId, role: "tool", content: JSON.stringify(receipt), toolCallId },
    { ...base, id: "after", parentId: resultId, role: "assistant", content: "After" },
  ];
  expect(atCompletion).toEqual([
    { type: "text", text: "Before" }, { type: "tool-call", result: receipt },
    { type: "data", data: surface }, { type: "text", text: "After" },
  ]);
  expect(visible(toThreadMessages(rows, "after").messages.map(({ message }) => message))).toEqual(
    atCompletion.map((part) => part.type === "data" ? { ...part, data: header } : part),
  );
  const resumed = foldResumeEvents(frames as BaseEvent[]);
  expect(resumed.content?.map((part) => part.type)).toEqual(["text", "tool-call", "data", "text"]);
  expect(resumed.content?.[2]).toEqual({ type: "data", name: A2UI_PART_NAME, data: surface });
  expect(resumed.status).toEqual({ type: "complete", reason: "unknown" });
  expect(JSON.stringify(requests[1])).toContain("follow-up");
  expect(JSON.stringify(requests[1])).not.toMatch(/a2ui_operations|htmlPage|ownbot\.surface|Text fallback only/);
});

test("a long comparison mounts a bounded row window that follows the table scroll position", async () => {
  const surface = testSurface("OwnBotComparison", { title: "Options", columns: ["Cost"],
    items: Array.from({ length: 1000 }, (_, index) => ({ label: `Option ${index + 1}`, values: ["$20"] })) });
  mounted = await mount(createElement(SurfaceContent, { surface }));
  const table = mounted.container.querySelector("table")!;
  expect(table.getAttribute("aria-rowcount")).toBe("1001");
  expect(table.querySelectorAll("tbody tr[data-row]").length).toBeLessThan(30);
  expect(table.textContent).toContain("Option 1");
  expect(table.textContent).not.toContain("Option 500");
  expect(table.querySelector("thead")?.classList.contains("sticky")).toBe(true);
  await settled(() => {
    table.parentElement!.scrollTop = 499 * 44;
    table.parentElement!.dispatchEvent(new window.Event("scroll"));
  });
  expect(table.textContent).toContain("Option 500");
  expect(table.textContent).not.toContain("Option 1");
});

test("a chart keeps its accessible data table in a closed disclosure", async () => {
  const surface = testSurface("OwnBotChart", { title: "Orders", kind: "line", series: ["Orders"], points: [{ label: "Tuesday", values: [18] }] });
  mounted = await mount(createElement(SurfaceContent, { surface }));
  const details = mounted.container.querySelector("details");
  expect(details?.open).toBe(false);
  expect(details?.querySelector("summary")?.textContent).toBe("Data");
  expect(details?.querySelector("table th[scope='row']")?.textContent).toBe("Tuesday");
});

test("all 12 line series use distinct visible dash patterns", async () => {
  // The plot loads lazily. Loading it first keeps a slow import out of the wait below.
  await import("../components/chat/a2ui-chart");
  vi.stubGlobal("ResizeObserver", class {
    constructor(private callback: (entries: Array<{ contentRect: { width: number; height: number } }>) => void) {}
    observe(target: HTMLElement) {
      if (target.matches(".recharts-responsive-container, .recharts-wrapper")) {
        queueMicrotask(() => this.callback([{ contentRect: { width: 600, height: 250 } }]));
      }
    }
    disconnect() {}
  });
  const series = Array.from({ length: 12 }, (_, index) => `Series ${index + 1}`);
  const surface = testSurface("OwnBotChart", { title: "Orders", kind: "line", series, points: [
    { label: "Monday", values: series.map((_, index) => index) }, { label: "Tuesday", values: series.map((_, index) => index + 1) },
  ] });
  mounted = await mount(createElement(SurfaceContent, { surface }));
  await vi.waitFor(() => expect(mounted!.container.querySelectorAll("path.recharts-line-curve")).toHaveLength(12));
  const lines = [...mounted.container.querySelectorAll("path.recharts-line-curve")];
  expect(new Set(lines.map((line) => line.getAttribute("stroke-dasharray"))).size).toBe(12);
  expect(lines.map((line) => line.getAttribute("stroke"))).toEqual(series.map((_, index) => `var(--a2ui-series-${index + 1})`));
  expect([...mounted.container.querySelectorAll(".recharts-legend-wrapper li svg path")].map((line) => line.getAttribute("stroke-dasharray")))
    .toEqual(lines.map((line) => line.getAttribute("stroke-dasharray")));
});

test("a history visual fetches its immutable body only near the viewport and reuses it on remount", async () => {
  const surface = testSurface("OwnBotStats", { title: "Orders received", items: [{ label: "Orders", value: "18" }] });
  const { a2ui_operations: _body, ...header } = surface;
  const fetch = vi.fn(async () => Response.json(surface));
  // The viewer lookup (/api/me) keys checklist state; only the surface body must wait for the viewport.
  const surfaceCalls = () => fetch.mock.calls.filter((call) => String((call as unknown[])[0]).includes("/surfaces/"));
  restore = configureApiClient({ fetch });
  let setNear!: () => void;
  vi.stubGlobal("IntersectionObserver", class {
    constructor(callback: (entries: Array<{ isIntersecting: boolean }>) => void) { setNear = () => callback([{ isIntersecting: true }]); }
    observe() {}
    disconnect() {}
  });
  const client = new QueryClient();
  const view = createElement(QueryClientProvider, { client, children: createElement(A2uiSurfacePart, {
    data: { ...header, template: "stats", title: "Orders received" }, threadId,
  }) });
  mounted = await mount(view);
  expect(mounted.container.textContent).toContain(surface.summary);
  expect(surfaceCalls()).toHaveLength(0);
  await settled(setNear);
  await vi.waitFor(() => expect(mounted!.container.querySelector("dl")?.textContent).toBe("Orders18"));
  expect(surfaceCalls()).toHaveLength(1);
  expect(fetch).toHaveBeenCalledWith(`/api/threads/${threadId}/surfaces/${surface.surfaceId}`, expect.anything());
  mounted.unmount();
  mounted = await mount(view);
  await settled(setNear);
  await vi.waitFor(() => expect(mounted!.container.querySelector("dl")?.textContent).toBe("Orders18"));
  expect(surfaceCalls()).toHaveLength(1);
  client.clear();
});

test.each([
  ["OwnBotComparison", { title: "Plans", columns: ["Price"], items: [{ label: "<script>Plan A</script>", values: ["$9"],
    image: { url: "https://images.example.test/a.jpg", alt: "Plan illustration" }, link: { url: "https://plans.example.test/a", label: "Details" } }] }, "table"],
  ["OwnBotChart", { title: "Orders", kind: "line", series: ["Units"], points: [{ label: "Monday", values: [13] }] }, "table"],
  ["OwnBotStats", { title: "Totals", items: [{ label: "Orders", value: "18" }] }, "dl"],
  ["OwnBotItinerary", { title: "Monday", stops: [{ time: "09:00", label: "Station" }] }, "ol"],
] as const)("renders %s as a native attributed visual on the pinned renderer", async (component, data, selector) => {
  const surface = testSurface(component, data, "v0.9.1");
  if (component === "OwnBotComparison") {
    surface.resolvedMedia = [{ kind: "image", url: "https://images.example.test/a.jpg", artifactId: crypto.randomUUID() }];
  }
  mounted = await mount(createElement("div", { className: "dark", style: { width: 320 } },
    createElement(A2uiSurfacePart, { data: surface })));
  await vi.waitFor(() => expect(mounted!.container.querySelector(selector)).not.toBeNull());
  expect(mounted.container.querySelector('section[aria-label="Visual from Atlas"]')).not.toBeNull();
  expect(mounted.container.querySelector("h3")?.textContent).toBe(data.title);
  expect(mounted.container.querySelector("script")).toBeNull();
  if (component === "OwnBotComparison") {
    const img = mounted.container.querySelector("img")!;
    expect(img.getAttribute("loading")).toBe("lazy");
    expect(img.getAttribute("referrerpolicy")).toBe("no-referrer");
    expect(img.alt).toBe("Plan illustration");
    const link = [...mounted.container.querySelectorAll("a")].find((anchor) => anchor.textContent?.includes("plans.example.test"))!;
    expect(link.textContent).toContain("plans.example.test");
    expect(link.rel).toBe("noopener noreferrer");
    expect(mounted.container.querySelector('div[role="region"]')?.getAttribute("tabindex")).toBe("0");
    await act(async () => img.dispatchEvent(new img.ownerDocument.defaultView!.Event("error")));
    expect(mounted.container.querySelector("img")).toBeNull();
    expect(mounted.container.textContent).toContain("Plan illustration");
  }
});

test.each([["OwnBotStats", 2], ["UnknownVisual", 1]] as const)("falls back for %s catalog revision %d", async (component, revision) => {
  const data = testSurface(component, { title: "Hidden", items: [{ label: "Orders", value: "18" }] }, "v0.9", revision);
  mounted = await mount(createElement(A2uiSurfacePart, { data }));
  await vi.waitFor(() => expect(mounted!.container.textContent).toContain(data.summary));
  expect(mounted.container.textContent).not.toContain("Hidden");
});

/**
 * Plays `frames` as the server's SSE answer through the bot agent and the pinned runtime: what is
 * visible when the run ends (before its live flags are forgotten), and after.
 */
async function playLive(frames: readonly object[] | ((runId: string) => readonly object[]), followUp = false, drop?: Error) {
  const encode = (events: readonly object[]) => events.map((frame) => `data: ${JSON.stringify(frame)}\n\n`).join("");
  const requests: Array<{ runId: string; messages: unknown }> = [];
  restore = configureApiClient({ fetch: async (input, init) => {
    const parsed = JSON.parse(typeof init?.body === "string" ? init.body : input instanceof Request ? await input.text() : "{}");
    requests.push(parsed);
    const replay = requests.length === 1 ? encode(typeof frames === "function" ? frames(parsed.runId) : frames) : ["RUN_STARTED", "RUN_FINISHED"].map((type) =>
      `data: ${JSON.stringify({ type, threadId, runId: parsed.runId })}\n\n`).join("");
    // A dropped connection fails the body read after the frames, as a browser reports a reset socket.
    let delivered = false;
    const body = drop && requests.length === 1 ? new ReadableStream<Uint8Array>({ pull(controller) {
      if (delivered) controller.error(drop);
      else controller.enqueue(new TextEncoder().encode(replay));
      delivered = true;
    } }) : replay;
    return new Response(body, { headers: { "content-type": "text/event-stream" } });
  } });
  let atCompletion: ReturnType<typeof visible> | undefined;
  const agent = createBotAgent({
    botId: "bot",
    resolveThreadId: async () => threadId,
    // As the real hook: an async history reload follows the run's end; the flags are forgotten after it.
    onRunEnd: async () => {
      await vi.waitFor(() => expect(runtime!.thread.getState().isRunning).toBe(false));
      atCompletion = visible(runtime!.thread.getState().messages);
    },
  });
  let runtime: AssistantRuntime | undefined;
  const runErrors = createRunErrorStore();
  function Probe() {
    runtime = useAgUiRuntime({ agent, onError: (error) => runErrors.report(threadId, error) });
    return null;
  }
  mounted = await mount(createElement(Probe));
  await act(async () => {
    runtime!.thread.append("hi");
  });
  await vi.waitFor(() => expect(atCompletion).toBeDefined());
  await vi.waitFor(() => expect(runtime!.thread.getState().isRunning).toBe(false));
  const first = { atCompletion: atCompletion!, after: visible(runtime!.thread.getState().messages) };
  if (followUp) {
    await act(async () => { runtime!.thread.append("follow-up"); });
    await vi.waitFor(() => expect(requests).toHaveLength(2));
    await vi.waitFor(() => expect(runtime!.thread.getState().isRunning).toBe(false));
  }
  return { ...first, requests, error: runErrors.get(threadId) };
}

test.each(["run_command", PROVIDER_ACTIVITY_TOOL])("live frames and linked history keep reasoning, text and %s calls in order", async (toolCallName) => {
  const runId = "00000000-0000-4000-8000-000000000002";
  const frames = [
    { type: "RUN_STARTED", threadId, runId },
    { type: "REASONING_START", messageId: "r1", timestamp: 1000 },
    { type: "REASONING_MESSAGE_START", messageId: "r1", role: "reasoning", timestamp: 1000 },
    { type: "REASONING_MESSAGE_CONTENT", messageId: "r1", delta: "**Plan**\nthink" },
    { type: "REASONING_MESSAGE_END", messageId: "r1", timestamp: 1500, metadata: { ownbot: { truncated: true } } },
    { type: "REASONING_END", messageId: "r1", timestamp: 1500 },
    { type: "TEXT_MESSAGE_START", messageId: "a1", role: "assistant" },
    { type: "TEXT_MESSAGE_CONTENT", messageId: "a1", delta: "one" },
    { type: "TEXT_MESSAGE_END", messageId: "a1" },
    { type: "TOOL_CALL_START", parentMessageId: "anchor", toolCallId: "call", toolCallName },
    { type: "TOOL_CALL_ARGS", toolCallId: "call", delta: "{}" },
    { type: "TOOL_CALL_END", toolCallId: "call" },
    { type: "TOOL_CALL_RESULT", messageId: "result", toolCallId: "call", content: "ok", role: "tool" },
    // A span and its message with different ids, and only whitespace inside.
    { type: "REASONING_START", messageId: "span", timestamp: 2000 },
    { type: "REASONING_MESSAGE_START", messageId: "m2", role: "reasoning", timestamp: 2000 },
    { type: "REASONING_MESSAGE_CONTENT", messageId: "m2", delta: "  \n " },
    { type: "REASONING_MESSAGE_END", messageId: "m2", timestamp: 2600, metadata: { ownbot: { truncated: false } } },
    { type: "REASONING_END", messageId: "span", timestamp: 2600 },
    { type: "TEXT_MESSAGE_START", messageId: "a2", role: "assistant" },
    { type: "TEXT_MESSAGE_CONTENT", messageId: "a2", delta: "two" },
    { type: "TEXT_MESSAGE_END", messageId: "a2" },
    { type: "RUN_FINISHED", threadId, runId },
  ];
  const { atCompletion: live, after } = await playLive(frames);

  const base = { createdAt: new Date(0).toISOString(), runId, reactions: [] };
  const rows: ThreadHistoryMessage[] = [
    { ...base, runId: null, id: "u", parentId: null, role: "user", content: "hi" },
    { ...base, id: "r1", parentId: "u", role: "reasoning", content: "**Plan**\nthink", reasoning: { startedAt: 1000, endedAt: 1500, spanId: "r1", truncated: true, interrupted: false } },
    { ...base, id: "a1", parentId: "r1", role: "assistant", content: "one" },
    { ...base, id: "anchor", parentId: "a1", role: "assistant", content: "", toolCalls: [{ id: "call", type: "function", function: { name: toolCallName, arguments: "{}" } }] },
    { ...base, id: "result", parentId: "anchor", role: "tool", content: "ok", toolCallId: "call" },
    { ...base, id: "m2", parentId: "result", role: "reasoning", content: "  \n ", reasoning: { startedAt: 2000, endedAt: 2600, spanId: "span", truncated: false, interrupted: false } },
    { ...base, id: "a2", parentId: "m2", role: "assistant", content: "two" },
  ];
  const replay = visible(toThreadMessages(rows, "a2").messages.map(({ message }) => message));

  expect(live).toEqual(replay);
  expect(replay.map((part) => part.type)).toEqual(["reasoning", "text", "tool-call", "reasoning", "text"]);
  expect(replay[0]).toMatchObject({ timing: { startedAt: 1000, completedAt: 1500 }, flags: { truncated: true, interrupted: false } });
  expect(replay[2]).toMatchObject({ result: "ok" });
  expect(replay[3]).toMatchObject({ text: "​", timing: { startedAt: 2000, completedAt: 2600 } });
  // The run is over: its live flags are forgotten (history carries them from here).
  expect(after[0]).toMatchObject({ flags: { truncated: false } });
});

const endings = {
  completed: { type: "RUN_FINISHED", outcome: { type: "success" } },
  "waiting for an approval": { type: "RUN_FINISHED", outcome: { type: "interrupt", interrupts: [{ id: "00000000-0000-4000-8000-0000000000aa", reason: "tool_call", toolCallId: "c" }] } },
  cancelled: { type: "RUN_ERROR", code: "cancelled", message: "cancelled" },
  failed: { type: "RUN_ERROR", code: "provider", message: "The run failed." },
};

test.each(Object.entries(endings))("a run %s keeps its live flags until the history reload ran, then forgets them", async (name, ending) => {
  const runId = "00000000-0000-4000-8000-000000000003";
  const frames = [
    { type: "RUN_STARTED", threadId, runId },
    { type: "REASONING_START", messageId: "r", timestamp: 1000 },
    { type: "REASONING_MESSAGE_START", messageId: "r", role: "reasoning", timestamp: 1000 },
    { type: "REASONING_MESSAGE_CONTENT", messageId: "r", delta: "thought" },
    { type: "REASONING_MESSAGE_END", messageId: "r", timestamp: 1200, metadata: { ownbot: { truncated: true, interrupted: true } } },
    { type: "REASONING_END", messageId: "r", timestamp: 1200 },
    ...(ending.type === "RUN_FINISHED" ? [{ ...ending, threadId, runId }] : [ending]),
  ];
  const { atCompletion, after, error } = await playLive(frames);
  expect(error?.title).toBe(name === "failed" ? "Something went wrong" : undefined);
  expect(atCompletion.find((part) => part.type === "reasoning")).toMatchObject({ flags: { truncated: true, interrupted: true } });
  expect(after.find((part) => part.type === "reasoning")).toMatchObject({ flags: { truncated: false, interrupted: false } });
});

test("a connection that drops after the run ended closes the run quietly, and one that drops before fails it", async () => {
  const runId = "00000000-0000-4000-8000-000000000004";
  const started = [{ type: "RUN_STARTED", threadId, runId }, { type: "TEXT_MESSAGE_START", messageId: "m", role: "assistant" },
    { type: "TEXT_MESSAGE_CONTENT", messageId: "m", delta: "Done" }, { type: "TEXT_MESSAGE_END", messageId: "m" }];
  const logged = vi.spyOn(console, "error").mockImplementation(() => {});
  try {
    const finished = await playLive([...started, { type: "RUN_FINISHED", threadId, runId }], false, new TypeError("network error"));
    expect(finished.error).toBeUndefined();
    expect(finished.after).toMatchObject([{ type: "text", text: "Done" }]);
    expect(logged.mock.calls.filter(([message]) => message === "Agent execution failed:")).toEqual([]);
    mounted?.unmount();
    mounted = undefined;
    if (restore) configureApiClient(restore);

    const dropped = await playLive(started, false, new TypeError("network error"));
    expect(dropped.error).toBeDefined();
  } finally {
    logged.mockRestore();
  }
});

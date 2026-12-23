import { mount, button, click, settled, type Mounted } from "../bots/connectors/test-dom";
import { createElement } from "react";
import { useAuiState } from "@assistant-ui/react";
import { queryKeys } from "@ownbot/client-core";
import type { PendingChatQueueItem, ThreadHistoryResponse } from "@ownbot/contracts";
import { afterEach, beforeEach, expect, test, vi } from "vitest";
import { QueryClient, QueryClientProvider, notifyManager } from "@tanstack/react-query";
import { RouterProvider, createMemoryRouter } from "react-router-dom";
import { configureApiClient, getApiClientConfig } from "../../api/client";
import { chatPath } from "../../app/routes";
import { TooltipProvider } from "../ui/tooltip";
import ChatWorkspace from "./chat-workspace";
import Composer from "./composer";
import { PageReplyContext, type SuggestPageReply } from "./page-reply";

notifyManager.setScheduler(queueMicrotask);
globalThis.getComputedStyle = window.getComputedStyle.bind(window);
globalThis.requestAnimationFrame = (callback) => setTimeout(() => callback(0), 0) as unknown as number;
globalThis.cancelAnimationFrame = (id) => clearTimeout(id);
// Base UI dialogs watch their portal.
globalThis.MutationObserver = window.MutationObserver;

const BOT = "bot-1";
let threadId: string;
const encoder = new TextEncoder();

interface RunCall {
  /** The text of the last user message the run was sent with. */
  text: string;
  resume: unknown;
  /** Answers 200 and starts the stream (RUN_STARTED). */
  admit(): void;
  /** Answers with an error status: the run was never admitted. */
  refuse(status: number, error: string): void;
  /** The answer is lost in transport: the client cannot tell whether the server kept the run. */
  lose(): void;
  frame(frame: object): void;
  /** Ends the stream with RUN_FINISHED. */
  complete(): void;
  end(): void;
}

let calls: RunCall[];
let stops: string[];
let queue: PendingChatQueueItem[];
let nextReason: PendingChatQueueItem["reason"];
let queueIdle: boolean;
let queuePosts: string[];
let changes: string[];
let queryClient: QueryClient;
let attached: RunCall[];
let external: ThreadHistoryResponse["activeRun"];
let reloadHistory: (() => Promise<Response>) | undefined;
let mounted: Mounted | undefined;
let restore: ReturnType<typeof configureApiClient> | undefined;
let router: ReturnType<typeof createMemoryRouter>;
const pageReply = { current: null as SuggestPageReply | null };

function textOf(content: unknown): string {
  if (typeof content === "string") return content;
  return Array.isArray(content) ? content.map((part: { text?: string }) => part.text ?? "").join("") : "";
}

function runCall(body: { threadId: string; runId: string; messages: { role: string; content: unknown }[]; resume?: unknown }, answer: (response: Response) => void, fail: (error: Error) => void): RunCall {
  let controller!: ReadableStreamDefaultController<Uint8Array>;
  const stream = new ReadableStream<Uint8Array>({ start: (c) => { controller = c; } });
  const frame = (event: object) => controller.enqueue(encoder.encode(`data: ${JSON.stringify(event)}\n\n`));
  const ids = { threadId: body.threadId, runId: body.runId };
  return {
    text: textOf(body.messages.filter((message) => message.role === "user").at(-1)?.content),
    resume: body.resume,
    admit() {
      answer(new Response(stream, { headers: { "content-type": "text/event-stream" } }));
      frame({ type: "RUN_STARTED", ...ids });
    },
    refuse(status, error) {
      answer(new Response(JSON.stringify({ error }), { status, headers: { "content-type": "application/json" } }));
    },
    lose: () => fail(new TypeError("Failed to fetch")),
    frame,
    complete() {
      frame({ type: "TEXT_MESSAGE_START", messageId: `m-${body.runId}`, role: "assistant" });
      frame({ type: "TEXT_MESSAGE_CONTENT", messageId: `m-${body.runId}`, delta: "ok" });
      frame({ type: "TEXT_MESSAGE_END", messageId: `m-${body.runId}` });
      frame({ type: "RUN_FINISHED", ...ids });
      controller.close();
    },
    end: () => controller.close(),
  };
}

async function fakeFetch(input: string | URL | Request, init?: RequestInit): Promise<Response> {
  const url = new URL(input instanceof Request ? input.url : String(input), "http://localhost/");
  const method = init?.method ?? "GET";
  const json = (status: number, body: unknown) => new Response(JSON.stringify(body), { status, headers: { "content-type": "application/json" } });
  if (method === "POST" && url.pathname === `/api/bots/${BOT}/threads`) {
    const now = new Date(0).toISOString();
    return json(201, { thread: { id: threadId, botId: BOT, title: null, createdAt: now, updatedAt: now, archivedAt: null } });
  }
  if (method === "GET" && url.pathname === `/api/bots/${BOT}/threads`) return json(200, { threads: [] });
  if (method === "POST" && url.pathname === `/api/agents/${BOT}/runs`) {
    const body = JSON.parse(String(init?.body));
    return new Promise((resolve, reject) => calls.push(runCall(body, resolve, reject)));
  }
  if (method === "POST" && url.pathname.endsWith("/stop")) {
    stops.push(url.pathname);
    return json(202, { status: "stopping" });
  }
  const thread = `/api/threads/${threadId}`;
  if (method === "POST" && url.pathname === thread + "/queue") {
    const { messageId, text } = JSON.parse(String(init?.body));
    queuePosts.push(text);
    if (queueIdle) return json(409, { error: "thread_idle" });
    queue.push({ id: messageId, text, status: "queued", reason: nextReason });
    return json(202, { status: "queued" });
  }
  if (url.pathname.startsWith(thread + "/queue/")) {
    const [id, action] = url.pathname.slice((thread + "/queue/").length).split("/");
    const row = queue.find((item) => item.id === id)!;
    changes.push(action ?? "edit");
    if (method === "PATCH") row.text = JSON.parse(String(init?.body)).text;
    if (action === "move-first") queue = [row, ...queue.filter((item) => item !== row)];
    if (action === "cancel") queue = queue.filter((item) => item !== row);
    if (action === "steer") { row.status = "steering"; row.reason = null; }
    return json(200, { status: action === "cancel" ? "cancelled" : row.status });
  }
  if (method === "GET" && url.pathname === thread + "/messages") {
    return reloadHistory ? reloadHistory() : json(200, { messages: [], headId: null, activeRun: external, queue });
  }
  if (method === "GET" && url.pathname === thread + "/events") {
    expect(url.searchParams.get("runId")).toBe(external?.runId);
    return new Promise((resolve, reject) => {
      const run = runCall({ runId: external!.runId, threadId: threadId, messages: [] }, resolve, reject);
      attached.push(run);
      run.admit();
    });
  }
  return json(503, { error: "unavailable" });
}

beforeEach(async () => {
  threadId = crypto.randomUUID();
  calls = [];
  stops = [];
  queue = [];
  queuePosts = [];
  changes = [];
  attached = [];
  queueIdle = false;
  nextReason = null;
  external = null;
  reloadHistory = undefined;
  restore = configureApiClient({ ...getApiClientConfig(), fetch: fakeFetch });
  queryClient = new QueryClient({ defaultOptions: { queries: { retry: false } } });
  const chat = createElement(ChatWorkspace, { botId: BOT, children: createElement(PageReplyContext.Provider, { value: pageReply },
    createElement(Composer, { opening: false, canSteer: true, busyMessageMode: "queue" }), createElement(Transcript),
  ) });
  router = createMemoryRouter([{ path: "*", element: chat }], { initialEntries: ["/c/new?bot=bot-1"] });
  mounted = await mount(createElement(QueryClientProvider, { client: queryClient }, createElement(TooltipProvider, null, createElement(RouterProvider, { router }))));
});

afterEach(() => {
  mounted?.unmount();
  queryClient.clear();
  mounted = undefined;
  if (restore) configureApiClient(restore);
});

function Transcript() {
  const messages = useAuiState((state) => state.thread.messages);
  return createElement("div", { "aria-label": "Transcript" }, messages.map(({ content }) => textOf(content)).join("\\n"));
}

const box = () => mounted!.container.querySelector<HTMLTextAreaElement>('textarea[aria-label="Message"]')!;
const queued = () => [...mounted!.container.querySelectorAll('[aria-label="Queued messages"] li p:first-child')].map((node) => node.textContent);
const queueNote = () => mounted!.container.querySelector('[aria-label="Queued messages"] > p')?.textContent ?? "";

async function typeText(text: string) {
  const setter = Object.getOwnPropertyDescriptor(window.HTMLTextAreaElement.prototype, "value")!.set!;
  await settled(() => {
    setter.call(box(), text);
    box().dispatchEvent(new window.Event("input", { bubbles: true }));
  });
}

async function pressEnter() {
  await settled(() => box().dispatchEvent(new window.KeyboardEvent("keydown", { key: "Enter", bubbles: true, cancelable: true })));
}

/** Types `text` and presses Enter. */
async function say(text: string) {
  await typeText(text);
  await pressEnter();
}

/** Waits (by condition, not time) for the fake server to have received `count` runs. */
const runsReceived = (count: number) => vi.waitFor(() => expect(calls).toHaveLength(count));
const idle = () => vi.waitFor(() => expect(mounted!.container.querySelector('[aria-label="Send message"]')).not.toBeNull());

test("a page reply only fills and focuses an empty composer", async () => {
  await idle();
  await typeText("My own draft");
  const beforeFocus = vi.fn();
  await settled(() => pageReply.current!("New suggestion", beforeFocus));
  expect(box().value).toBe("My own draft");
  expect(beforeFocus).not.toHaveBeenCalled();
  await typeText("");
  const text = "Show <details> as text.";
  await settled(() => pageReply.current!(text, beforeFocus));
  expect(box().value).toBe(text);
  expect(document.activeElement).toBe(box());
  expect(beforeFocus).toHaveBeenCalledOnce();
  expect(calls).toHaveLength(0);
  expect(queuePosts).toHaveLength(0);
  await pressEnter();
  await runsReceived(1);
  expect(calls[0]?.text).toBe(text);
});

test("a word an input method composes step by step stays one word in the box", async () => {
  const setter = Object.getOwnPropertyDescriptor(window.HTMLTextAreaElement.prototype, "value")!.set!;
  // Vietnamese Telex: "t", "to", "tom", then "tóm" replace each other until the word is committed.
  await settled(() => box().dispatchEvent(new window.CompositionEvent("compositionstart", { bubbles: true })));
  for (const step of ["t", "to", "tom", "tóm"]) {
    // Outside act, as a browser delivers it: act would batch away the render that breaks the word.
    const writes: string[] = [];
    const area = box();
    Object.defineProperty(area, "value", { configurable: true, get: () => Object.getOwnPropertyDescriptor(window.HTMLTextAreaElement.prototype, "value")!.get!.call(area), set: (value: string) => { writes.push(value); setter.call(area, value); } });
    setter.call(area, step);
    area.setSelectionRange(step.length, step.length);
    area.dispatchEvent(new window.InputEvent("input", { bubbles: true, isComposing: true }));
    await settled(() => {});
    delete (area as { value?: unknown }).value;
    // The page never writes into the box mid-word: a write ends the composition in a browser.
    expect(writes).toEqual([]);
    expect(area.value).toBe(step);
  }
  await settled(() => box().dispatchEvent(new window.CompositionEvent("compositionend", { bubbles: true, data: "tóm" })));
  expect(box().value).toBe("tóm");
});

const section = () => mounted!.container.querySelector<HTMLElement>('[aria-label="Queued messages"]')!;
const notice = () => mounted!.container.querySelector('[aria-label="Unconfirmed message"]');

async function startLocal() {
  await say("first");
  await runsReceived(1);
  await settled(() => calls[0]!.admit());
}

test("one button stops a running reply and turns into queueing when the person types", async () => {
  await startLocal();
  const labelled = (name: string) => mounted!.container.querySelector(`button[aria-label="${name}"]`);
  await vi.waitFor(() => expect(labelled("Stop generating")).not.toBeNull());
  expect(labelled("Queue message")).toBeNull();
  await typeText("later");
  await vi.waitFor(() => expect(labelled("Queue message")).not.toBeNull());
  expect(labelled("Stop generating")).toBeNull();
  await typeText("");
  await vi.waitFor(() => expect(labelled("Stop generating")).not.toBeNull());
  expect(labelled("Queue message")).toBeNull();
});

test("busy Enter and Send use the host queue; rows provide editing, moving, steering and removal", async () => {
  await startLocal();
  await say("one");
  await vi.waitFor(() => expect(queued()).toEqual(["one"]));
  await typeText("two");
  await click(button(mounted!.container, "Queue message"));
  await vi.waitFor(() => expect(queued()).toEqual(["one", "two"]));
  expect(queuePosts).toEqual(["one", "two"]);
  expect(calls).toHaveLength(1);

  const second = section().querySelectorAll("li")[1]!;
  await click(button(second, "Edit"));
  const editor = second.querySelector("textarea")!;
  const setter = Object.getOwnPropertyDescriptor(window.HTMLTextAreaElement.prototype, "value")!.set!;
  await settled(() => {
    setter.call(editor, "edited");
    editor.dispatchEvent(new window.Event("input", { bubbles: true }));
  });
  await click(button(second, "Save"));
  await vi.waitFor(() => expect(queued()).toEqual(["one", "edited"]));
  await click(button(second, "Move first"));
  await vi.waitFor(() => expect(queued()).toEqual(["edited", "one"]));

  await click(button(second, "Steer"));
  await vi.waitFor(() => expect(second.textContent).toContain("Steering…"));
  expect(second.querySelectorAll("button")).toHaveLength(0);
  await click(button(section(), "Remove"));
  await vi.waitFor(() => expect(queued()).toEqual(["edited"]));
  expect(changes).toEqual(["edit", "move-first", "steer", "cancel"]);
  expect(calls).toHaveLength(1);

  const unload = new window.Event("beforeunload", { cancelable: true });
  window.dispatchEvent(unload);
  expect(unload.defaultPrevented).toBe(false);
  await settled(() => void router.navigate(chatPath(threadId)));
  expect(router.state.location.pathname).toBe(chatPath(threadId));
});

test("the provider fallback explains why it waits and only a failed steer can be retried", async () => {
  await startLocal();
  nextReason = "provider_unsupported";
  await say("unsupported");
  await vi.waitFor(() => expect(section()?.textContent).toContain("This provider cannot take messages mid-turn; it runs next."));
  expect(section().querySelector("li")?.textContent).not.toContain("Steer");

  nextReason = "steer_failed";
  await say("try again");
  await vi.waitFor(() => expect(section().textContent).toContain("Could not steer; it runs next."));
  expect(button(section().querySelectorAll("li")[1]!, "Steer")).toBeDefined();
});

test("thread_idle falls back to a normal send when the local stream ends", async () => {
  await startLocal();
  queueIdle = true;
  await say("after completion");
  await vi.waitFor(() => expect(queuePosts).toEqual(["after completion"]));
  expect(calls).toHaveLength(1);
  await settled(() => calls[0]!.complete());
  await runsReceived(2);
  expect(calls[1]!.text).toBe("after completion");
  await settled(() => { calls[1]!.admit(); calls[1]!.complete(); });
});

test("a refused normal send gives its text back to the box", async () => {
  await say("hello");
  await runsReceived(1);
  await settled(() => calls[0]!.refuse(409, "thread_busy"));
  await vi.waitFor(() => expect(box().value).toBe("hello"));
  expect(queued()).toEqual([]);
});

test("an unconfirmed normal send is shown without replaying it", async () => {
  await say("hello");
  await runsReceived(1);
  reloadHistory = async () => Response.json({ error: "offline" }, { status: 503 });
  await settled(() => calls[0]!.lose());
  await vi.waitFor(() => expect(notice()?.textContent).toContain("hello"));
  expect(box().value).toBe("");
  expect(calls).toHaveLength(1);
  const unload = new window.Event("beforeunload", { cancelable: true });
  window.dispatchEvent(unload);
  expect(unload.defaultPrevented).toBe(true);
  await click(button(mounted!.container, "Edit and resend"));
  expect(box().value).toBe("hello");
  expect(notice()).toBeNull();
});

test("a pending approval confirms a normal steer-away send and leaves the queued message on the host", async () => {
  await startLocal();
  await say("later");
  await vi.waitFor(() => expect(queued()).toEqual(["later"]));
  reloadHistory = async () => Response.json({ error: "offline" }, { status: 503 });
  await settled(() => {
    const call = calls[0]!;
    call.frame({ type: "TOOL_CALL_START", toolCallId: "tc-1", toolCallName: "delete_file" });
    call.frame({ type: "TOOL_CALL_ARGS", toolCallId: "tc-1", delta: "{}" });
    call.frame({ type: "TOOL_CALL_END", toolCallId: "tc-1" });
    call.frame({ type: "RUN_FINISHED", threadId: threadId, runId: "r", outcome: {
      type: "interrupt", interrupts: [{ id: "int-1", reason: "tool_call", toolCallId: "tc-1" }],
    } });
    call.end();
  });
  await idle();
  await vi.waitFor(() => expect(queueNote()).toContain("Waiting for approval."));
  await say("do this instead");
  await click(button(document.body, "Cancel action and send"));
  await runsReceived(2);
  expect(calls[1]!.text).toBe("do this instead");
  expect(calls[1]!.resume).toEqual([expect.objectContaining({ interruptId: "int-1", status: "cancelled" })]);
  expect(queuePosts).toEqual(["later"]);
});

test("a new run found in history attaches once and shows live text without a client run POST", async () => {
  await startLocal();
  external = { runId: crypto.randomUUID(), startSeq: 42 };
  await settled(() => calls[0]!.complete());
  await vi.waitFor(() => expect(attached).toHaveLength(1));
  await settled(() => {
    const run = attached[0]!;
    run.frame({ type: "TEXT_MESSAGE_START", messageId: "remote-answer", role: "assistant" });
    run.frame({ type: "TEXT_MESSAGE_CONTENT", messageId: "remote-answer", delta: "Streaming the next turn" });
  });
  await vi.waitFor(() => expect(mounted!.container.querySelector('[aria-label="Transcript"]')?.textContent).toContain("Streaming the next turn"));
  expect(button(mounted!.container, "Stop generating")).toBeDefined();
  await settled(() => { queryClient.setQueryData(queryKeys.threadMessages(threadId), { messages: [], headId: null, activeRun: external }); });
  expect(attached).toHaveLength(1);
  expect(calls).toHaveLength(1);
  const finished = external;
  external = null;
  await settled(() => {
    const run = attached[0]!;
    run.frame({ type: "TEXT_MESSAGE_END", messageId: "remote-answer" });
    run.frame({ type: "RUN_FINISHED", threadId, runId: finished.runId });
    run.end();
  });
});

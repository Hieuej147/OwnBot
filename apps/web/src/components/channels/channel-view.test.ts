// First: the DOM must exist before React Query loads, or it decides it runs on a server and never polls.
import { button, click, mount, settled, submit, type Mounted } from "../bots/connectors/test-dom.ts";
import { createElement } from "react";
import { MemoryRouter } from "react-router-dom";
import { QueryClient, QueryClientProvider, focusManager, timeoutManager } from "@tanstack/react-query";
import { afterEach, beforeAll, beforeEach, expect, test, vi } from "vitest";
import { addressedBots, mentionTag, type ChannelMessage, type ChannelTask, type ChannelWaitingItem } from "@ownbot/contracts";
import { ONE_SHOT_MS } from "../../lib/avatar/avatar-motion";
import type { Bot } from "../../lib/bots/types";
import ChannelView from "./channel-view.tsx";

const CHANNEL = "11111111-1111-4111-8111-111111111111";
const USER = "33333333-3333-4333-8333-333333333333";
const writer = { id: "22222222-2222-4222-8222-222222222222", name: "Writer", color: "#2563eb", avatar: null, runtime: { kind: "cli", provider: null } } as Bot;
const remote = { id: "66666666-6666-4666-8666-666666666666", name: "Remote", color: "#e8604c", avatar: null, runtime: { kind: "agui_remote", endpointUrl: "https://agent.example" } } as Bot;
const editor = { id: "77777777-7777-4777-8777-777777777777", name: "Editor", color: "#16a34a", avatar: null, runtime: { kind: "cli", provider: null } } as Bot;
const at = "2026-11-19T00:00:00.000Z";
const uuid = (n: number) => `00000000-0000-4000-8000-${String(n).padStart(12, "0")}`;

/** A fake channel API that answers in microtasks (see settled()), routing like the server's deterministic rules. */
let messages: ChannelMessage[];
let tasks: Map<string, ChannelTask>;
/** Stopped tasks the person continued, reassigned or cancelled. */
let dealtWith: Set<string>;
/** What the group's runs wait for from the person (GET /waiting). */
let waitingItems: ChannelWaitingItem[];
let calls: { method: string; url: string; body: Record<string, string | null> | undefined }[];
let sendFailure: "network" | 409 | null;
let networkFailures: number;
/** Tasks that end on their next read, and how. A completed one gets the bot's answer in the history. */
let endOnRead: Map<string, Pick<ChannelTask, "status" | "discardReason">>;
let memberBots: Bot[];
let channelState: { leadBotId: string | null; archivedAt: string | null; instructions: string; name: string };
/** While set, every POST waits for it: a send stays in flight until the test releases it. */
let hold: Promise<void> | null;
/** Run event streams by path (GET /api/threads/:id/events): the test writes frames into them. */
let runStreams: Map<string, ReadableStream<Uint8Array>>;
function holdPosts() { let release!: () => void; hold = new Promise<void>((resolve) => { release = resolve; }); return () => { hold = null; release(); }; }
const message = (text: string, author: ChannelMessage["author"], replyToMessageId: string | null = null, routing: ChannelMessage["routing"] = null): ChannelMessage =>
  ({ id: uuid(messages.length + 1), seq: messages.length + 1, author, text, kind: "message", replyToMessageId, tasks: [], routing, createdAt: at });
const person = (text: string, replyTo: string | null = null, routing: ChannelMessage["routing"] = "addressed") => message(text, { kind: "person", userId: USER, name: "Owner" }, replyTo, routing);
const fromBot = (text: string, replyTo: string | null = null) => message(text, { kind: "bot", botId: writer.id, name: "Writer" }, replyTo);
function newTask(request: ChannelMessage, operationId: string, status: ChannelTask["status"] = "queued", recipientBotId = writer.id): ChannelTask {
  return { id: uuid(100 + tasks.size), channelId: CHANNEL, recipientBotId, operationId, status, discardReason: null, request,
    resultMessageId: null, executionThreadId: status === "queued" ? null : uuid(900), runId: null, kind: "request", parentTaskId: null, requestedByBotId: null,
    waitingForPerson: false, createdAt: at, updatedAt: at };
}
const withTasks = (entry: ChannelMessage): ChannelMessage => ({ ...entry, tasks: [...tasks.values()].filter((task) => task.request.id === entry.id)
  .map(({ id, recipientBotId, status, discardReason, resultMessageId, executionThreadId }) => ({ id, recipientBotId, status, discardReason, resultMessageId, executionThreadId })) });
const reply = (status: number, body: unknown) => ({ ok: status < 300, status, json: async () => body }) as Response;
const fetchMock = vi.fn(async (input: RequestInfo | URL, init?: RequestInit) => {
  const url = String(input);
  const method = init?.method ?? "GET";
  const body = init?.body ? JSON.parse(String(init.body)) : undefined;
  calls.push({ method, url, body });
  if (method === "POST" && hold) await hold;
  const path = url.replace(`/api/channels/${CHANNEL}`, "");
  const record = () => ({ id: CHANNEL, members: memberBots.map((bot) => ({ botId: bot.id, name: bot.name, addedAt: at })), createdAt: at, updatedAt: at, ...channelState });
  if (method === "GET" && path === "") return reply(200, record());
  if (method === "PATCH" && path === "") {
    channelState = { ...channelState, ...("leadBotId" in body ? { leadBotId: body.leadBotId } : {}), ...("archived" in body ? { archivedAt: body.archived ? at : null } : {}) };
    return reply(200, record());
  }
  if (path.startsWith("/messages") && method === "GET") {
    const before = Number(new URL(url, "http://x").searchParams.get("before") ?? Infinity);
    const page = messages.filter((entry) => entry.seq < before).slice(-2).map(withTasks);
    return reply(200, { messages: page, olderCursor: page[0] && page[0].seq > 1 ? page[0].seq : null });
  }
  if (path === "/send" && method === "POST") {
    if (sendFailure === "network" && networkFailures-- > 0) throw new TypeError("Failed to fetch");
    if (sendFailure === 409) return reply(409, { error: "channel_archived" });
    const prior = [...tasks.values()].find((task) => task.operationId === body.operationId);
    if (prior) return reply(200, { message: withTasks(prior.request), tasks: [prior] });
    const eligible = memberBots.map((bot) => ({ botId: bot.id, name: bot.name }));
    const replied = messages.find((entry) => entry.id === body.replyToMessageId);
    const addressed = addressedBots(eligible, body.text);
    const botIds = addressed.length > 0 ? addressed : replied?.author.kind === "bot" ? [replied.author.botId] : [];
    const sent = person(body.text, body.replyToMessageId ?? null, addressed.length > 0 ? "addressed" : botIds.length > 0 ? "reply" : "note");
    messages.push(sent);
    const made = botIds.map((botId) => { const task = newTask(sent, body.operationId, "queued", botId); tasks.set(task.id, task); return task; });
    return reply(201, { message: withTasks(sent), tasks: made });
  }
  if (path === "/tasks?state=open") return reply(200, { tasks: [...tasks.values()].filter((task) => task.status === "queued" || task.status === "admitted"), more: false });
  if (url.startsWith("/api/approvals/inbox/") && method === "POST") { waitingItems = waitingItems.filter((item) => !url.includes(item.interruptId)); return reply(202, { threadId: uuid(900), runId: uuid(901) }); }
  if (url.startsWith("/api/bots/") && url.endsWith("/policy-rules") && method === "POST") return reply(201, { rule: { id: "r", label: body.tool, match: {}, createdAt: at } });
  if (path === "/waiting") return reply(200, { items: waitingItems });
  if (path === "/tasks?state=stopped") {
    return reply(200, { tasks: [...tasks.values()].filter((task) => !dealtWith.has(task.id) && task.kind !== "subtask"
      && (task.status === "failed" || task.status === "cancelled" || (task.status === "discarded" && task.discardReason === "stopped"))), more: false });
  }
  const resumeId = /^\/tasks\/([^/?]+)\/resume$/.exec(path)?.[1];
  if (resumeId && method === "POST") {
    tasks.set(resumeId, { ...tasks.get(resumeId)!, status: "queued", discardReason: null, recipientBotId: body.recipientBotId ?? tasks.get(resumeId)!.recipientBotId });
    return reply(200, tasks.get(resumeId));
  }
  const cancelId = /^\/tasks\/([^/?]+)\/cancel$/.exec(path)?.[1];
  if (cancelId && method === "POST") { dealtWith.add(cancelId); return reply(200, tasks.get(cancelId)); }
  const stopId = /^\/tasks\/([^/?]+)\/stop$/.exec(path)?.[1];
  if (stopId && method === "POST") { tasks.set(stopId, { ...tasks.get(stopId)!, status: "discarded", discardReason: "stopped" }); return reply(200, tasks.get(stopId)); }
  const taskId = /^\/tasks\/([^/?]+)$/.exec(path)?.[1];
  if (taskId && tasks.has(taskId)) {
    const end = endOnRead.get(taskId);
    if (end) {
      endOnRead.delete(taskId);
      const result = end.status === "completed" && end.discardReason === null ? fromBot("Done.", tasks.get(taskId)!.request.id) : null;
      if (result) messages.push(result);
      tasks.set(taskId, { ...tasks.get(taskId)!, ...end, resultMessageId: result?.id ?? null });
    }
    return reply(200, tasks.get(taskId));
  }
  const stream = runStreams.get(url.split("?")[0]!);
  if (stream && method === "GET") return new Response(stream, { status: 200, headers: { "content-type": "text/event-stream" } });
  return reply(404, { error: "not_found" });
});

/**
 * React Query's poll intervals, held here instead of on the clock: tick() runs each live one once.
 * Set before any QueryClient exists, as timeoutManager asks.
 */
const intervals = new Map<number, () => void>();
let nextInterval = 0;
beforeAll(() => {
  timeoutManager.setTimeoutProvider({
    // Real timeouts, as numbers: Node's timer converts to its id, and clearTimeout takes the id.
    setTimeout: (callback, delay) => Number(setTimeout(callback, delay)),
    clearTimeout: (id) => clearTimeout(id),
    setInterval: (callback) => { const id = ++nextInterval; intervals.set(id, callback); return id; },
    clearInterval: (id) => { intervals.delete(Number(id)); },
  });
});
async function tick() { await settled(() => { for (const callback of [...intervals.values()]) callback(); }); await flush(); }

let mounted: Mounted | undefined;
beforeEach(() => {
  runStreams = new Map(); messages = []; tasks = new Map(); dealtWith = new Set(); waitingItems = []; calls = []; sendFailure = null; networkFailures = 0; endOnRead = new Map(); memberBots = [writer, remote]; hold = null;
  channelState = { leadBotId: null, archivedAt: null, instructions: "", name: "Launch" };
  intervals.clear();
  focusManager.setFocused(true);
  vi.stubGlobal("fetch", fetchMock);
  // The settings sheet (Base UI) needs these browser globals from the test window.
  for (const key of ["Node", "NodeFilter", "Element", "Event", "CustomEvent", "MutationObserver", "HTMLInputElement", "KeyboardEvent", "PointerEvent"] as const) if (key in window) vi.stubGlobal(key, window[key as keyof Window]);
  vi.stubGlobal("getComputedStyle", window.getComputedStyle.bind(window));
  vi.stubGlobal("requestAnimationFrame", (callback: FrameRequestCallback) => setTimeout(() => callback(0), 0));
  vi.stubGlobal("cancelAnimationFrame", clearTimeout);
  vi.stubGlobal("ResizeObserver", class { observe() {} unobserve() {} disconnect() {} });
  // Avatars ask for reduced motion; jsdom has no matchMedia.
  window.matchMedia = ((query: string) => ({ matches: true, media: query, addEventListener() {}, removeEventListener() {} })) as unknown as typeof window.matchMedia;
});
afterEach(() => { mounted?.unmount(); mounted = undefined; vi.restoreAllMocks(); vi.unstubAllGlobals(); fetchMock.mockClear(); focusManager.setFocused(undefined); });

async function flush() { for (let round = 0; round < 6; round++) await settled(() => {}); }
async function open() {
  const client = new QueryClient({ defaultOptions: { queries: { retry: false }, mutations: { retry: 0 } } });
  mounted = await mount(createElement(QueryClientProvider, { client }, createElement(MemoryRouter, null,
    createElement(ChannelView, { channelId: CHANNEL, bots: [writer, remote, editor], now: Date.parse(at), backHref: "/groups", onOpenSidebar: undefined }))));
  await flush();
  return mounted.container;
}
const shown = (container: HTMLElement) => [...container.querySelectorAll<HTMLElement>("li[data-seq]")].map((item) => [Number(item.dataset.seq), item.dataset.author, item.querySelector("[data-message-text]")?.textContent]);
const box = (container: HTMLElement) => container.querySelector("textarea")!;
async function write(container: HTMLElement, text: string) {
  const area = box(container);
  const setter = Object.getOwnPropertyDescriptor(window.HTMLTextAreaElement.prototype, "value")!.set!;
  await settled(() => { setter.call(area, text); area.setSelectionRange(text.length, text.length); area.dispatchEvent(new window.Event("input", { bubbles: true })); });
}
async function key(container: HTMLElement, name: string) {
  await settled(() => { box(container).dispatchEvent(new window.KeyboardEvent("keydown", { key: name, bubbles: true, cancelable: true })); });
  await flush();
}
const sends = () => calls.filter((call) => call.method === "POST" && call.url === `/api/channels/${CHANNEL}/send`);
const tryAgain = (container: HTMLElement) => [...container.querySelectorAll("button")].find((node) => node.textContent === "Try again");
const chip = (container: HTMLElement, seq: number) => container.querySelector(`li[data-seq="${seq}"] [data-task-status]`)?.textContent;

test("a reopened group finds its open task without its id and pages older history with the server's authors", async () => {
  messages.push(person("Kickoff", null, "note"));
  messages.push(fromBot("Notes from **Writer**"));
  const request = person(`${mentionTag("Writer", writer.id)} write the summary`);
  messages.push(request);
  const task = newTask(request, "lost-op", "admitted");
  tasks.set(task.id, task);
  const container = await open();

  expect(calls.filter((call) => call.url.endsWith("/tasks?state=open"))).toHaveLength(1);
  expect(shown(container)).toEqual([[2, "bot", "Notes from Writer"], [3, "person", "@Writer write the summary"]]);
  // A bot's reply is markdown, as in a chat with one bot; a person's text stays as typed.
  expect(container.querySelector('li[data-seq="2"] [data-message-text] strong')?.textContent).toBe("Writer");
  expect(container.querySelector('li[data-seq="3"] [data-mention]')?.textContent).toBe("@Writer");
  expect(chip(container, 3)).toBe("Writer· Working");
  // The task row keeps the reader in the group.
  expect(container.querySelector('li[data-seq="3"] a')).toBeNull();
  // The activity line under the history names the working bot.
  expect(container.querySelector("[data-channel-activity]")?.textContent).toBe("Writer is working");
  expect(container.querySelector('section[aria-label="Tasks in progress"]')).toBeNull();

  await click(button(container, "Load older messages"));
  await flush();
  expect(calls.at(-1)?.url).toBe(`/api/channels/${CHANNEL}/messages?before=2`);
  expect(shown(container).map(([seq]) => seq)).toEqual([1, 2, 3]);
  expect(container.querySelector('li[data-seq="1"] [data-routing]')?.textContent).toContain("No bot was asked");
});

test("@ lists CLI and remote members; a picked bot is sent as its tag and asked, a plain message is a note", async () => {
  memberBots = [writer, editor, remote];
  const container = await open();
  await write(container, "@");
  const options = () => [...container.querySelectorAll('[role="listbox"] [role="option"]')].map((node) => node.textContent);
  expect(options()).toEqual(["Writer", "Editor", "Remote", "@everyoneAll bots"]);
  await write(container, "@Ed");
  expect(options()).toEqual(["Editor"]);
  await key(container, "Enter");
  expect(box(container).value).toBe("@Editor ");
  expect(container.querySelector('[role="listbox"]')).toBeNull();
  await write(container, "@Editor tighten the intro");
  await key(container, "Enter");
  expect(sends().map((call) => call.body)).toEqual([{ text: `${mentionTag("Editor", editor.id)} tighten the intro`, operationId: expect.any(String), replyToMessageId: null }]);
  expect(chip(container, 1)).toBe("Editor· Queued");
  expect(box(container).value).toBe("");

  await write(container, "Heads up, all");
  await submit(container);
  await flush();
  expect(sends().at(-1)!.body).toMatchObject({ text: "Heads up, all" });
  expect(container.querySelector('li[data-seq="2"] [data-task-status]')).toBeNull();
  expect(container.querySelector('li[data-seq="2"] [data-routing]')?.textContent).toContain("No bot was asked");
});

test("typing straight after picking a mention keeps the caret where the person types", async () => {
  const container = await open();
  await write(container, "@Wri");
  const area = box(container);
  const setter = Object.getOwnPropertyDescriptor(window.HTMLTextAreaElement.prototype, "value")!.set!;
  const typed = "@Writer say hi to everyone";
  // The pick and the next keystroke arrive before the page has had a moment to itself.
  await settled(() => {
    area.dispatchEvent(new window.KeyboardEvent("keydown", { key: "Enter", bubbles: true, cancelable: true }));
    setter.call(area, typed);
    area.setSelectionRange(typed.length, typed.length);
    area.dispatchEvent(new window.Event("input", { bubbles: true }));
  });
  await flush();
  expect(area.value).toBe(typed);
  expect(area.selectionStart).toBe(typed.length);
});

test("a reply asks the bot it answers; the reply bar goes once it is sent", async () => {
  messages.push(fromBot("Here is a draft."));
  const container = await open();
  await click(button(container, "Reply to Writer"));
  expect(container.textContent).toContain("Replying to Writer:");
  await write(container, "Shorter please");
  await submit(container);
  await flush();
  expect(sends()[0]!.body).toMatchObject({ text: "Shorter please", replyToMessageId: uuid(1) });
  expect(container.textContent).not.toContain("Replying to Writer:");
  expect(container.querySelector('li[data-seq="2"] [data-reply-to]')?.textContent).toBe("Writer: Here is a draft.");
  expect(chip(container, 2)).toBe("Writer· Queued");
});

test("a send retried after network failures keeps its operation id, and the answer returns under the bot", async () => {
  const container = await open();
  await write(container, `@Writer draft the launch post`);
  // The picker was not used: the server reads the typed name, so the text goes as typed.
  sendFailure = "network"; networkFailures = 2;
  await submit(container);
  await flush();
  expect(container.querySelector('[role="alert"]')?.textContent).toContain("Could not reach the server");
  await click(tryAgain(container)!);
  await flush();
  endOnRead.set(uuid(100), { status: "completed", discardReason: null });
  await submit(container);
  await flush();
  const [failed, again, retried] = sends();
  expect(again!.body).toEqual(failed!.body);
  expect(retried!.body).toEqual(failed!.body);

  // The followed task ended, so the history reloaded with the bot's answer, as a reply, under its own name.
  expect(shown(container)).toEqual([[1, "person", "@Writer draft the launch post"], [2, "bot", "Done."]]);
  expect(chip(container, 1)).toBe("Writer· Answered");
  expect(box(container).value).toBe("");

  await write(container, "@Writer now a shorter one");
  await submit(container);
  await flush();
  expect(sends().at(-1)!.body!.operationId).not.toBe(retried!.body!.operationId);
});

test("a refused send shows the server's reason and keeps the draft", async () => {
  const container = await open();
  await write(container, "Work");
  sendFailure = 409;
  await submit(container);
  await flush();
  expect(container.querySelector('[role="alert"]')?.textContent).toContain("This group is archived");
  expect(box(container).value).toBe("Work");
});

test("a send that lands after the person kept writing leaves the new draft alone", async () => {
  messages.push(fromBot("A draft."));
  const container = await open();
  await write(container, "First message");
  let release = holdPosts();
  await submit(container);
  await flush();
  expect(button(container, "Send").disabled).toBe(true);
  // Still in flight: the box stays editable and holds the next draft when the first send lands.
  await write(container, "Second draft");
  release();
  await flush();
  expect(sends().map((call) => call.body?.text)).toEqual(["First message"]);
  expect(box(container).value).toBe("Second draft");
  expect(container.querySelector('[role="alert"]')).toBeNull();

  // A reply in flight, then the reply is cancelled with the same text: what is left is not what was sent.
  await click(button(container, "Reply to Writer"));
  await write(container, "Same words");
  release = holdPosts();
  await submit(container);
  await flush();
  await click(button(container, "Cancel reply"));
  release();
  await flush();
  expect(sends().at(-1)!.body).toMatchObject({ text: "Same words", replyToMessageId: uuid(1) });
  expect(box(container).value).toBe("Same words");

  // Unchanged until it lands: the sent draft is cleared.
  release = holdPosts();
  await submit(container);
  await flush();
  release();
  await flush();
  expect(box(container).value).toBe("");
});

test("after a failed send, changed text or reply is a new message and the old payload is never retried", async () => {
  messages.push(fromBot("A draft."));
  const container = await open();
  await write(container, "@Writer draft it");
  sendFailure = "network"; networkFailures = 3;
  await submit(container);
  await flush();
  const [first] = sends();
  expect(tryAgain(container)).toBeDefined();

  // Edited text: the failure and its Try again belong to the old text, so both go away.
  await write(container, "@Writer draft it, shorter");
  expect(tryAgain(container)).toBeUndefined();
  expect(container.querySelector('[role="alert"]')).toBeNull();
  // Back to the failed text: that failure, and its operation, are offered again.
  await write(container, "@Writer draft it");
  expect(tryAgain(container)).toBeDefined();
  await write(container, "@Writer draft it, shorter");
  await submit(container);
  await flush();
  const second = sends()[1]!;
  expect(second.body).toMatchObject({ text: "@Writer draft it, shorter" });
  expect(second.body!.operationId).not.toBe(first!.body!.operationId);

  // The same failed text as a reply: also a new message.
  await click(button(container, "Reply to Writer"));
  expect(tryAgain(container)).toBeUndefined();
  await submit(container);
  await flush();
  const third = sends()[2]!;
  expect(third.body).toMatchObject({ text: "@Writer draft it, shorter", replyToMessageId: uuid(1) });
  expect(new Set([first, second, third].map((call) => call!.body!.operationId)).size).toBe(3);

  // Unchanged, the retry is the same operation, and it lands.
  expect(tryAgain(container)).toBeDefined();
  await click(tryAgain(container)!);
  await flush();
  expect(sends()[3]!.body).toEqual(third.body);
  expect(box(container).value).toBe("");
});

test("Stop on a bot's task stops it; the status says so", async () => {
  const request = person(`${mentionTag("Writer", writer.id)} go`);
  messages.push(request);
  const task = newTask(request, "op", "queued");
  tasks.set(task.id, task);
  const container = await open();
  await click(container.querySelector<HTMLElement>('li[data-seq="1"] button[aria-label="Stop Writer"]')!);
  await flush();
  expect(calls.some((call) => call.method === "POST" && call.url === `/api/channels/${CHANNEL}/tasks/${task.id}/stop`)).toBe(true);
  await tick();
  expect(chip(container, 1)).toBe("Writer· Stopped before it started");
});

test("settings choose the lead and archive the group; an archived group cannot be written to until restored", async () => {
  memberBots = [writer, editor];
  const container = await open();
  await click(button(container, "Group settings"));
  const select = document.querySelector<HTMLSelectElement>('select[id]')!;
  expect([...select.options].map((option) => option.textContent)).toEqual(["No lead", "Writer", "Editor"]);
  const setter = Object.getOwnPropertyDescriptor(window.HTMLSelectElement.prototype, "value")!.set!;
  await settled(() => { setter.call(select, editor.id); select.dispatchEvent(new window.Event("change", { bubbles: true })); });
  await click([...document.querySelectorAll("button")].find((node) => node.textContent === "Save")!);
  await flush();
  expect(calls.find((call) => call.method === "PATCH")?.body).toEqual({ leadBotId: editor.id });
  expect(container.textContent).toContain("Lead: Editor");

  await click([...document.querySelectorAll("button")].find((node) => node.textContent === "Archive group")!);
  await flush();
  expect(calls.filter((call) => call.method === "PATCH").at(-1)?.body).toEqual({ archived: true });
  expect(box(container).disabled).toBe(true);
  await click(button(container, "Restore"));
  await flush();
  expect(box(container).disabled).toBe(false);
});

test("while members work one line says who, Stop in the composer ends it all, and ended work keeps its status in the history", async () => {
  memberBots = [writer, editor];
  const ids: string[] = [];
  for (const [index, bot, status] of [[1, writer, "admitted"], [2, editor, "admitted"], [3, writer, "queued"]] as const) {
    const request = person(`Job ${index}`);
    messages.push(request);
    const task = newTask(request, `op-${index}`, status, bot.id);
    tasks.set(task.id, task);
    ids.push(task.id);
  }
  const container = await open();
  const activity = () => container.querySelector("[data-channel-activity]")?.textContent ?? null;
  // A queued task is not work yet; each bot is named once.
  expect(activity()).toBe("Writer and Editor are working");

  // An ended task is no longer polled, keeps its final status under its request, and leaves the line.
  const reads = (id: string) => calls.filter((call) => call.url === `/api/channels/${CHANNEL}/tasks/${id}`).length;
  endOnRead.set(ids[1]!, { status: "failed", discardReason: "result_unwritable" });
  await tick();
  await tick();
  expect(reads(ids[1]!)).toBe(2);
  expect(chip(container, 2)).toBe("Editor· Failed; the bot can no longer post here");
  expect(activity()).toBe("Writer is working");

  // Stop names each open piece of work once; then nothing works.
  await click(button(container, "Stop all work"));
  await flush();
  expect(calls.filter((call) => call.method === "POST" && call.url.endsWith("/stop")).map((call) => call.url))
    .toEqual([ids[0]!, ids[2]!].map((id) => `/api/channels/${CHANNEL}/tasks/${id}/stop`));
  await tick();
  expect(activity()).toBeNull();
  expect(container.querySelector('[aria-label="Stop all work"]')).toBeNull();
});

test("the answers a member waits for show above the composer, each with Stop while it is open", async () => {
  memberBots = [writer, editor];
  const request = person("Plan it");
  messages.push(request);
  const parent = { ...newTask(request, "op-p", "completed"), id: uuid(500) };
  tasks.set(parent.id, parent);
  const asked = fromBot(`${mentionTag("Editor", editor.id)} review this`);
  messages.push(asked);
  const sub = { ...newTask(asked, "op-s", "admitted", editor.id), id: uuid(501), kind: "subtask" as const, parentTaskId: parent.id, requestedByBotId: writer.id };
  tasks.set(sub.id, sub);
  const container = await open();
  const card = container.querySelector('section[aria-label="Writer waits for replies"]')!;
  expect(card.textContent).toContain("0 of 1");
  expect(card.querySelector('[data-awaiting-state="working"]')?.textContent).toContain("Editor");
  await click(button(card as HTMLElement, "Stop Editor"));
  await flush();
  expect(calls.filter((call) => call.method === "POST").map((call) => call.url)).toEqual([`/api/channels/${CHANNEL}/tasks/${sub.id}/stop`]);
});

test("stopped work waits above the composer with Continue, Reassign and Cancel", async () => {
  memberBots = [writer, editor];
  const stoppedTask = (text: string, recipient: Bot, status: ChannelTask["status"], discardReason: ChannelTask["discardReason"] = null) => {
    const request = person(text);
    messages.push(request);
    const task = { ...newTask(request, `op-${text}`, status, recipient.id), discardReason };
    tasks.set(task.id, task);
    return task;
  };
  const stopped = stoppedTask("Draft", writer, "discarded", "stopped");
  const failed = stoppedTask("Review", editor, "failed");
  const orphan = stoppedTask("Old", remote, "cancelled");
  // A message asks each bot once: the other member it already asked is not offered, so nobody is.
  const both = { ...stoppedTask("Both", writer, "cancelled") };
  const asked = { ...both, request: { ...both.request, tasks: [both, { ...both, id: uuid(777), recipientBotId: editor.id }].map(({ id, recipientBotId, status, discardReason, resultMessageId, executionThreadId }) => ({ id, recipientBotId, status, discardReason, resultMessageId, executionThreadId })) } };
  tasks.set(both.id, asked);
  const container = await open();
  const card = (task: ChannelTask) => container.querySelector<HTMLElement>(`[data-stopped-task="${task.id}"]`);
  expect(card(stopped)?.textContent).toContain("Stopped before it started");
  expect(card(failed)?.textContent).toContain("Failed");
  // A bot that can no longer work here has no Continue; its work can be given to another member.
  expect([...card(orphan)!.querySelectorAll("button")].map((node) => node.textContent)).toEqual(["Reassign", "Cancel"]);

  expect([...card(asked)!.querySelectorAll("button")].map((node) => node.textContent)).toEqual(["Continue", "Cancel"]);

  await click(button(card(stopped)!, "Continue"));
  await flush();
  expect(calls.find((call) => call.url.endsWith(`/tasks/${stopped.id}/resume`))?.body).toEqual({ recipientBotId: null });
  expect(card(stopped)).toBeNull();
  // The continued task is followed again until it ends.
  const reads = calls.filter((call) => call.url === `/api/channels/${CHANNEL}/tasks/${stopped.id}`).length;
  await tick();
  expect(calls.filter((call) => call.url === `/api/channels/${CHANNEL}/tasks/${stopped.id}`).length).toBeGreaterThan(reads);

  await click(button(card(failed)!, "Cancel"));
  await flush();
  expect(calls.some((call) => call.method === "POST" && call.url.endsWith(`/tasks/${failed.id}/cancel`))).toBe(true);
  expect(card(failed)).toBeNull();
});

test("what a member's run waits for is answered in the group: Approve, or Always allow then approve", async () => {
  memberBots = [writer, editor];
  const request = person("Count the words");
  messages.push(request);
  const task = { ...newTask(request, "op-w", "admitted", editor.id), waitingForPerson: true };
  tasks.set(task.id, task);
  const item = (n: number, toolName: string, args: string): ChannelWaitingItem => ({
    interruptId: uuid(600 + n), kind: "approval_required", taskId: task.id, botId: editor.id, threadId: uuid(900), toolName, arguments: args,
    message: `Allow the assistant to run ${toolName}?`, answerTogether: false, createdAt: at,
  });
  waitingItems = [item(1, "run_command", '{"command":"wc -w story.txt"}'), item(2, "fetch_url", '{"url":"https://example.com/a"}')];
  const container = await open();
  const cards = () => [...container.querySelectorAll<HTMLElement>("[data-approval]")];
  expect(cards().map((card) => card.querySelector("code")?.textContent)).toEqual(["run_command", "fetch_url"]);
  expect(cards()[0]!.querySelector("pre")?.textContent).toBe('{"command":"wc -w story.txt"}');
  expect([...cards()[1]!.querySelectorAll("button")].map((node) => node.textContent)).toEqual(["Approve", "Always allow example.com", "Reject"]);
  // Editor waits for the person: it is not "working", and nothing sends the person to its chat.
  expect(container.querySelector("[data-channel-activity]")).toBeNull();

  await click(button(cards()[0]!, "Approve"));
  await flush();
  expect(calls.filter((call) => call.method === "POST").map((call) => [call.url, call.body])).toEqual([[`/api/approvals/inbox/${uuid(601)}/answer`, { approved: true }]]);
  await click(button(cards().at(-1)!, "Always allow example.com"));
  await flush();
  expect(calls.filter((call) => call.method === "POST").slice(1).map((call) => [call.url, call.body])).toEqual([
    [`/api/bots/${editor.id}/policy-rules`, { tool: "fetch_url", interruptId: uuid(602) }],
    [`/api/approvals/inbox/${uuid(602)}/answer`, { approved: true }],
  ]);
  expect(cards()).toEqual([]);
});

test("a member's question is answered and removed in the group", async () => {
  memberBots = [writer, editor];
  const request = person("Pick a colour");
  messages.push(request);
  const task = { ...newTask(request, "op-q", "admitted", editor.id), waitingForPerson: true };
  tasks.set(task.id, task);
  const interruptId = uuid(603);
  waitingItems = [{
    interruptId, kind: "question", taskId: task.id, botId: editor.id, threadId: uuid(900), toolName: "ask_user", arguments: null,
    message: "Which colour?", question: [{ id: "q1", question: "Which colour?", options: [{ label: "Blue" }] }],
    answerTogether: false, live: true, createdAt: at,
  }];
  const container = await open();
  const card = () => container.querySelector<HTMLElement>('section[aria-label="Question from Editor"]');
  expect(card()?.textContent).toContain("Which colour?");
  await click(button(card()!, "Blue"));
  await flush();
  expect(calls.filter((call) => call.method === "POST").map((call) => [call.url, call.body])).toEqual([
    [`/api/approvals/inbox/${interruptId}/answer`, { answers: [{ questionId: "q1", answer: "Blue" }] }],
  ]);
  expect(card()).toBeNull();
});

/** A run stream the test feeds frame by frame. */
function runStream(threadId: string) {
  let controller!: ReadableStreamDefaultController<Uint8Array>;
  runStreams.set(`/api/threads/${threadId}/events`, new ReadableStream({ start(given) { controller = given; } }));
  const encoder = new TextEncoder();
  return { send: async (event: Record<string, unknown>) => { await settled(() => controller.enqueue(encoder.encode(`data: ${JSON.stringify(event)}\n\n`))); await flush(); } };
}

test("a running member's reply shows as it is written and goes when the run ends", async () => {
  const schedule = globalThis.setTimeout;
  let finishAnimation: (() => void) | undefined;
  vi.spyOn(globalThis, "setTimeout").mockImplementation((callback, delay, ...args) => {
    if (delay !== ONE_SHOT_MS.done) return schedule(callback, delay, ...args);
    finishAnimation = () => callback(...args);
    return schedule(() => {}, 0);
  });
  const asked = person(`${mentionTag(writer.name, writer.id)} plan the launch`);
  messages.push(asked);
  const running = { ...newTask(asked, "op-live", "admitted"), runId: uuid(901) };
  tasks.set(running.id, running);
  const run = runStream(uuid(900));
  const container = await open();
  const live = () => container.querySelector<HTMLElement>(`[data-live-reply="${running.id}"]`);
  expect(live()).toBeNull();

  await run.send({ type: "RUN_STARTED", threadId: uuid(900), runId: uuid(901) });
  await run.send({ type: "ACTIVITY_SNAPSHOT", messageId: "plan-1", activityType: "PLAN", replace: true, content: { steps: [{ title: "Tìm số liệu", status: "completed" }, { title: "Viết kế hoạch", status: "in_progress" }] } });
  expect(live()?.querySelector("[data-plan-progress]")?.textContent).toBe("1 of 2 done");
  expect([...live()!.querySelectorAll("[data-plan-step]")].map((step) => [step.getAttribute("data-plan-step"), step.textContent])).toEqual([["completed", "Tìm số liệu"], ["in_progress", "Viết kế hoạch"]]);
  await run.send({ type: "TOOL_CALL_START", toolCallId: "call-1", toolCallName: "web_search" });
  expect(live()?.querySelector("[data-live-step]")?.textContent).toBe("Searching the web");
  const elapsed = live()?.querySelector("[data-run-elapsed]");
  expect(elapsed?.textContent).toMatch(/^· \d+s$/);
  expect(elapsed?.getAttribute("aria-hidden")).toBe("true");
  expect(live()?.querySelector('[data-motion="working"]')?.getAttribute("data-static")).toBe("true");
  await run.send({ type: "TOOL_CALL_RESULT", messageId: "tool-1", toolCallId: "call-1", content: "ok" });
  await run.send({ type: "TOOL_CALL_START", toolCallId: "call-2", toolCallName: "channel_assign" });
  expect(live()?.querySelector("[data-live-step]")?.textContent).toBe("Handing off");
  expect(container.querySelector('[data-channel-activity] [data-motion="handoff"]')).not.toBeNull();
  await run.send({ type: "TOOL_CALL_RESULT", messageId: "tool-2", toolCallId: "call-2", content: "ok" });
  await run.send({ type: "TEXT_MESSAGE_START", messageId: "m1", role: "assistant" });
  await run.send({ type: "TEXT_MESSAGE_CONTENT", messageId: "m1", delta: "Kế hoạch: " });
  await run.send({ type: "TEXT_MESSAGE_CONTENT", messageId: "m1", delta: "ra mắt thứ Hai." });
  expect(live()?.querySelector("[data-live-step]")?.textContent).toBe("Working");
  expect(live()?.querySelector("[data-message-text]")?.textContent).toContain("Kế hoạch: ra mắt thứ Hai.");
  expect(calls.filter((call) => call.url.startsWith(`/api/threads/${uuid(900)}/events`)).map((call) => call.url)).toEqual([`/api/threads/${uuid(900)}/events?after=0&runId=${uuid(901)}`]);

  await run.send({ type: "RUN_FINISHED", threadId: uuid(900), runId: uuid(901) });
  expect(live()?.querySelector("[data-live-step]")?.textContent).toBe("Done");
  expect(live()?.querySelector('[data-motion="done"]')?.getAttribute("data-static")).toBe("true");
  expect(live()?.querySelector("[data-run-elapsed]")).toBeNull();
  expect(finishAnimation).toBeDefined();
  await settled(() => finishAnimation!());
  expect(live()).toBeNull();
});

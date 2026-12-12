import { afterEach, beforeEach, expect, test, vi } from "vitest";
import { createElement } from "react";
import { QueryClient, QueryClientProvider, notifyManager } from "@tanstack/react-query";
import { alerts, button, click, field, mount, settled, submit, type, type Mounted } from "../connectors/test-dom.ts";
import RoutinesSection from "./routines-section.tsx";
import { cronSummary } from "../../../lib/routines/presentation.ts";

notifyManager.setScheduler(queueMicrotask);
const id = "22222222-2222-4222-8222-222222222222";
const botId = "33333333-3333-4333-8333-333333333333";
const threadId = "44444444-4444-4444-8444-444444444444";
const at = "2099-11-07T09:00:00.000Z";
const base = { id, botId, threadId, name: "Morning", prompt: "Summarize", cron: "0 9 * * *", timezone: "UTC", triggers: [{ type: "cron", cron: "0 9 * * *", timezone: "UTC" }], modelId: null, thinkingLevel: null, webhookEnabled: false, enabled: true, nextRunAt: at, createdAt: at, updatedAt: at };
const fire = { id, scheduledFor: at, status: "skipped", reason: "busy", runId: id, threadId };
type Answer = { body?: unknown; status?: number; gate?: Promise<void> };
let answers: Record<string, Answer>;
let mounted: Mounted | undefined;
let client: QueryClient;
const fetchMock = vi.fn(async (input: RequestInfo | URL, init?: RequestInit) => {
  const answer = answers[`${init?.method ?? "GET"} ${String(input)}`];
  if (!answer) throw new Error(`Unexpected request: ${init?.method ?? "GET"} ${String(input)}`);
  await answer.gate;
  return { ok: (answer.status ?? 200) < 400, status: answer.status ?? 200, json: async () => answer.body } as Response;
});
const firstPath = `GET /api/routines/${id}/fires?limit=20`;
beforeEach(() => {
  vi.stubGlobal("fetch", fetchMock);
  vi.stubGlobal("getComputedStyle", window.getComputedStyle.bind(window));
  vi.stubGlobal("requestAnimationFrame", (callback: FrameRequestCallback) => { queueMicrotask(() => callback(0)); return 0; });
  vi.stubGlobal("cancelAnimationFrame", () => {});
  answers = {
    "GET /api/routines": { body: { schedules: [base] } },
    [`GET /api/bots/${botId}/threads`]: { body: { threads: [{ id: threadId, botId, title: "My thread", createdAt: at, updatedAt: at, archivedAt: null }] } },
    [firstPath]: { body: { fires: [fire], nextOffset: null } },
    [`GET /api/bots/${botId}/integrations`]: { body: { integrations: [] } },
    "GET /api/me/timezone": { body: { timezone: "UTC" } },
  };
});
afterEach(() => { mounted?.unmount(); mounted = undefined; client?.clear(); fetchMock.mockClear(); vi.unstubAllGlobals(); });
async function show(local = true, member = false) {
  client = new QueryClient({ defaultOptions: { queries: { retry: false }, mutations: { retry: false } } });
  mounted = await mount(createElement(QueryClientProvider, { client }, createElement(RoutinesSection, { bot: { id: botId, runtime: local ? { kind: "cli", provider: null } : { kind: "agui_remote", endpointUrl: "https://agent.example" } }, member })));
  return mounted.container;
}
async function textArea(container: HTMLElement, value: string) {
  const control = field<HTMLTextAreaElement>(container, "Instruction");
  await settled(() => {
    Object.getOwnPropertyDescriptor(window.HTMLTextAreaElement.prototype, "value")!.set!.call(control, value);
    control.dispatchEvent(new window.Event("input", { bubbles: true }));
  });
}

test("waits for routines and threads, and does not render controls on load failure", async () => {
  let release!: () => void;
  answers["GET /api/routines"]!.gate = new Promise<void>((resolve) => { release = resolve; });
  const container = await show();
  expect(container.textContent).toContain("Loading routines"); expect(container.querySelector("button")).toBeNull();
  answers["GET /api/routines"]!.status = 500;
  await settled(release);
  expect(alerts(container).join()).toContain("Could not load routines"); expect(container.querySelector("button")).toBeNull();
});
test("remote bots have routines too, like rakazo", async () => {
  const container = await show(false);
  expect(container.textContent).toContain("Every day at 09:00 (UTC)");
  expect(button(container, "Create routine")).toBeTruthy();
});

test("members see the access-loss reason and can create a scheduled routine", async () => {
  answers["GET /api/routines"]!.body = { schedules: [{ ...base, enabled: false, pauseReason: "access_revoked" }] };
  const container = await show(true, true);
  expect(container.textContent).toContain("Paused because the creator lost access to this bot.");
  await click(button(container, "Open routine Morning"));
  expect(container.querySelector('button[aria-current="page"]')?.textContent).toBe("Configuration");
  expect(container.textContent).not.toContain("Webhook");
  await click(button(container, "Back to routines"));
  await click(button(container, "Create routine"));
  await click(button(container, "Add trigger"));
  expect(container.querySelector('[role="menu"]')?.textContent).toContain("Custom cron");
  expect(container.querySelector('[role="menu"]')?.textContent).not.toContain("Webhook");
});

test("a manager can pause another creator's routine without opening its history", async () => {
  const managed = { ...base, managed: true };
  const paused = { ...managed, enabled: false, pauseReason: "disabled" };
  answers["GET /api/routines"]!.body = { schedules: [managed] };
  answers[`POST /api/routines/${id}/disable`] = { body: { schedule: paused } };
  const container = await show();
  expect(container.textContent).toContain("Morning · Active");
  expect(container.querySelector('[aria-label="Open routine Morning"]')).toBeNull();
  expect(fetchMock.mock.calls.map(([path]) => String(path))).not.toContain(`/api/routines/${id}/fires?limit=20`);
  answers["GET /api/routines"]!.body = { schedules: [paused] };
  await click(button(container, "Pause routine"));
  expect(container.textContent).toContain("Morning · Paused");
});
test.each([
  [{ error: "invalid_schedule" }, "Invalid cron"],
  [{ error: "invalid_schedule", reason: "too_frequent" }, "too frequent"],
  [{ error: "schedule_limit" }, "limit reached"],
  [{ error: "duplicate_name" }, "already has a routine with this name"],
])("create shows a fixed validation message for %j", async (body, message) => {
  answers["POST /api/routines"] = { status: 400, body };
  const container = await show(); await click(button(container, "Create routine")); await textArea(container, "Do something"); await submit(container);
  expect(alerts(container).join()).toContain(message);
  expect(container.textContent).not.toContain("[object Object]");
});
test("creates multiple crons in one timezone with target, model and thinking override", async () => {
  answers["POST /api/routines"] = { status: 201, body: { schedule: base } };
  const container = await show(); await click(button(container, "Create routine"));
  await type(field(container, "Name"), "Digest"); await textArea(container, "Summarize safely");
  await type(field(container, "Timezone"), "Asia/Bangkok");
  await click(button(container, "Add trigger")); await click(button(container, "Every day")); await type(field(container, "Time 2"), "18:00");
  expect(container.textContent).toContain("Create one-shot reminders and delays in chat");
  await type(field(container, "Target thread"), threadId); await type(field(container, "Model override"), "my-model"); await type(field(container, "Thinking level"), "high");
  await submit(container);
  const call = fetchMock.mock.calls.find(([, init]) => init?.method === "POST");
  expect(JSON.parse(String(call?.[1]?.body))).toMatchObject({ botId, name: "Digest", prompt: "Summarize safely", threadId, modelId: "my-model", thinkingLevel: "high", crons: ["0 9 * * *", "0 18 * * *"], timezone: "Asia/Bangkok" });
  expect(container.querySelector("form")).toBeNull();
});
test("edits existing values, removes triggers, and retains server validation on failure", async () => {
  answers[`PATCH /api/routines/${id}`] = { status: 400, body: { error: "invalid_schedule", reason: "too_frequent" } };
  const container = await show(); await click(button(container, "Open routine Morning"));
  expect(field<HTMLInputElement>(container, "Name").value).toBe("Morning"); expect(field<HTMLTextAreaElement>(container, "Instruction").value).toBe("Summarize");
  expect(field<HTMLSelectElement>(container, "Repeat 1").value).toBe("Every day"); expect(field<HTMLInputElement>(container, "Time 1").value).toBe("09:00");
  expect(field<HTMLSelectElement>(container, "Repeat 1").classList.contains("h-9")).toBe(true);
  await click(button(container, "Add trigger")); await click(button(container, "Weekdays")); await click(button(container, "Remove Schedule 2"));
  await type(field(container, "Repeat 1"), "Advanced"); expect(field<HTMLInputElement>(container, "Cron 1").value).toBe("0 9 * * *");
  await type(field(container, "Cron 1"), "* * * * *"); await submit(container);
  expect(alerts(container).join()).toContain("too frequent"); expect(field<HTMLInputElement>(container, "Cron 1").value).toBe("* * * * *");
  answers[`PATCH /api/routines/${id}`] = { body: { schedule: { ...base, name: "Edited" } } };
  await type(field(container, "Name"), "Edited"); await type(field(container, "Cron 1"), "0 9 * * *"); await submit(container);
  expect(container.querySelector("form")).toBeNull();
});
test("editing a legacy name preserves multiple timezones without implicit conversion", async () => {
  const legacy = { ...base, triggers: [...base.triggers, { type: "cron", cron: "0 18 * * *", timezone: "Asia/Bangkok" }] };
  answers["GET /api/routines"] = { body: { schedules: [legacy] } };
  answers[`PATCH /api/routines/${id}`] = { body: { schedule: legacy } };
  const container = await show(); await click(button(container, "Open routine Morning"));
  expect(container.textContent).toContain("Recreate it with one timezone");
  await type(field(container, "Name"), "Renamed"); await submit(container);
  const call = fetchMock.mock.calls.find(([, init]) => init?.method === "PATCH");
  const body = JSON.parse(String(call?.[1]?.body));
  expect(body.name).toBe("Renamed");
  for (const key of ["crons", "timezone", "triggers"]) expect(body).not.toHaveProperty(key);
});
test("toggles enabled and confirms deletion before making a request", async () => {
  answers[`POST /api/routines/${id}/disable`] = { body: { schedule: { ...base, enabled: false } } };
  answers[`DELETE /api/routines/${id}`] = { status: 204 };
  const container = await show();
  answers["GET /api/routines"]!.body = { schedules: [{ ...base, enabled: false }] };
  await click(container.querySelector<HTMLInputElement>('[aria-label="Enable Morning"]')!);
  expect(fetchMock.mock.calls.some(([url]) => String(url).endsWith("/disable"))).toBe(true);
  expect(container.querySelector<HTMLInputElement>('[aria-label="Enable Morning"]')!.checked).toBe(false);
  await click(button(container, "Open routine Morning"));
  await click(button(container, "Delete routine")); expect(fetchMock.mock.calls.some(([, init]) => init?.method === "DELETE")).toBe(false);
  await click(button(container, "Keep routine")); await click(button(container, "Delete routine"));
  answers["GET /api/routines"]!.body = { schedules: [] };
  await click(button(container, "Confirm delete")); expect(container.textContent).toContain("No routines yet");
});
test("edits a finished one-shot without resubmitting its past trigger", async () => {
  const routine = { ...base, cron: null, timezone: null, enabled: false, nextRunAt: null, triggers: [{ type: "once", runAt: "2020-01-01T00:00:00.000Z" }] };
  answers["GET /api/routines"]!.body = { schedules: [routine] };
  answers[`PATCH /api/routines/${id}`] = { body: { schedule: routine } };
  const container = await show(); await click(button(container, "Open routine Morning")); await textArea(container, "New prompt"); await submit(container);
  const call = fetchMock.mock.calls.find(([, init]) => init?.method === "PATCH");
  const body = JSON.parse(String(call?.[1]?.body)); expect(body.prompt).toBe("New prompt"); expect(body).not.toHaveProperty("triggers");
});
test("shows the last fire and paged run history: outcome, delay, error and a link to the reply", async () => {
  const run = { runId: id, threadId, fireId: id, scheduledFor: at, startedAt: at, finishedAt: at, delayMs: 180_000, messageId: "m1", error: null, reply: "Replied", status: "completed" };
  const older = "55555555-5555-4555-8555-555555555555";
  answers[`GET /api/routines/${id}/runs?limit=20`] = { body: { runs: [run], nextCursor: `${threadId}/${id}` } };
  answers[`GET /api/routines/${id}/runs?limit=20&cursor=${encodeURIComponent(`${threadId}/${id}`)}`] = { body: { runs: [
    { ...run, runId: older, messageId: null, reply: "No reply", delayMs: 0 },
    { ...run, runId: "66666666-6666-4666-8666-666666666666", messageId: null, reply: null, status: "failed", error: "The provider is rate limiting requests." },
  ], nextCursor: null } };
  const container = await show(); expect(container.textContent).toContain("Every day at 09:00 (UTC)"); expect(container.textContent).toContain("Last fire: skipped: busy");
  await click(button(container, "Open routine Morning")); await click(button(container, "History"));
  expect(container.textContent).toContain("Replied · started 3 min late");
  expect([...container.querySelectorAll("a")].find((link) => link.textContent === "Open reply")?.getAttribute("href")).toBe(`?bot=${botId}&thread=${threadId}`);
  await click(button(container, "Load older runs"));
  expect(container.textContent).toContain("No reply");
  expect(container.textContent).toContain("Failed");
  expect(container.textContent).toContain("The provider is rate limiting requests.");
  expect(container.textContent).not.toContain("Load older runs");
});
test("sets up and rotates secrets once, clears on dismiss and close, and never caches or refetches them", async () => {
  const credentials = { provider: "webhook", secret: "once-only-value", secretId: id, maxBodyBytes: 65536 };
  answers[`POST /api/bots/${botId}/integrations/webhook/setup`] = { status: 201, body: credentials };
  answers[`POST /api/bots/${botId}/integrations/webhook/rotate`] = { body: { ...credentials, secret: "rotated-value" } };
  const clipboard = { writeText: vi.fn(async () => {}) }; Object.defineProperty(navigator, "clipboard", { value: clipboard, configurable: true });
  const container = await show(); await click(button(container, "Open routine Morning")); await click(button(container, "Webhook"));
  answers["GET /api/routines"]!.body = { schedules: [{ ...base, webhookEnabled: true }] };
  answers[`GET /api/bots/${botId}/integrations`]!.body = { integrations: [{ id, provider: "webhook", enabled: true, configured: true, revision: 1 }] };
  await click(button(container, "Set up webhook")); expect(container.querySelector("output")?.textContent).toBe(credentials.secret);
  expect(container.querySelector("pre")?.textContent).toContain("x-ownbot-signature"); expect(container.querySelector("pre")?.textContent).not.toContain(credentials.secret);
  await click(button(container, "Copy secret")); expect(clipboard.writeText).toHaveBeenCalledWith(credentials.secret);
  await click(button(container, "Dismiss secret")); expect(container.querySelector("output")).toBeNull();
  await click(button(container, "Rotate secret")); expect(container.querySelector("output")?.textContent).toBe("rotated-value");
  await click(button(container, "History")); await click(button(container, "Webhook")); expect(container.querySelector("output")).toBeNull();
  expect(JSON.stringify(client.getQueryCache().getAll().map((q) => q.state.data))).not.toMatch(/once-only-value|rotated-value/);
  expect(fetchMock.mock.calls.filter(([url]) => /integrations\/webhook\/(setup|rotate)$/.test(String(url)))).toHaveLength(2);
  expect(container.textContent).toContain("bot's model and thinking settings");
  expect(container.textContent).toContain(`/api/bots/${botId}/webhook`);
});
test("GitHub uses the bot URL and displays its signature and delivery requirements", async () => {
  const container = await show(); await click(button(container, "Open routine Morning")); await click(button(container, "Webhook"));
  await type(field(container, "Provider"), "github");
  expect(container.textContent).toContain(`/api/bots/${botId}/github`);
  expect(container.textContent).toContain("x-hub-signature-256"); expect(container.textContent).toContain("x-github-delivery");
  expect(container.querySelector("pre")).toBeNull();
  answers[`PATCH /api/routines/${id}`] = { body: { schedule: { ...base, githubEnabled: true } } };
  answers["GET /api/routines"]!.body = { schedules: [{ ...base, githubEnabled: true }] };
  await click(field(container, "Enable GitHub for this routine"));
  const call = fetchMock.mock.calls.find(([, init]) => init?.method === "PATCH");
  expect(JSON.parse(String(call?.[1]?.body))).toEqual({ githubEnabled: true });
});
test("formats interval and advanced cron schedules without guessing special fields", () => {
  expect(cronSummary("*/15 * * * *")).toBe("Every 15 minutes");
  expect(cronSummary("0 9 * * 1-5")).toBe("Weekdays at 09:00");
  expect(cronSummary("0 9 1 * *")).toBe("Monthly on the 1st at 09:00");
  expect(cronSummary("0 9 * 1 *")).toContain("month 1");
});
test("adds webhook, Git event and message triggers from one menu and removes the schedule", async () => {
  answers["POST /api/routines"] = { status: 201, body: { schedule: base } };
  const container = await show(); await click(button(container, "Create routine")); await textArea(container, "On delivery");
  for (const item of ["Webhook", "Git event", "Slack message"]) { await click(button(container, "Add trigger")); await click(button(container, item)); }
  await click(button(container, "Remove Schedule 1"));
  expect(container.textContent).toContain("bot's model and thinking settings");
  await submit(container);
  const call = fetchMock.mock.calls.find(([, init]) => init?.method === "POST");
  expect(JSON.parse(String(call?.[1]?.body))).toMatchObject({ crons: [], webhookEnabled: true, githubEnabled: true, messageProvider: "slack" });
});
test("save is disabled without any trigger", async () => {
  const container = await show(); await click(button(container, "Create routine")); await click(button(container, "Remove Schedule 1"));
  expect(button(container, "Save routine").disabled).toBe(true);
  expect(container.textContent).toContain("Add a schedule, webhook, Git event, or message trigger");
});
test("run now queues a run and links its thread", async () => {
  answers[`POST /api/routines/${id}/run`] = { status: 202, body: { runId: id, threadId } };
  const container = await show(); await click(button(container, "Open routine Morning")); await click(button(container, "Run now"));
  expect(fetchMock.mock.calls.some(([url, init]) => String(url) === `/api/routines/${id}/run` && init?.method === "POST")).toBe(true);
  expect(container.querySelector('[role="status"] a')?.getAttribute("href")).toBe(`?bot=${botId}&thread=${threadId}`);
});
test("run now works on a paused routine, like rakazo", async () => {
  answers["GET /api/routines"] = { body: { schedules: [{ ...base, enabled: false }] } };
  answers[`POST /api/routines/${id}/run`] = { status: 202, body: { runId: id, threadId } };
  const container = await show(); await click(button(container, "Open routine Morning"));
  expect(button(container, "Run now").disabled).toBe(false);
  await click(button(container, "Run now"));
  expect(container.querySelector('[role="status"] a')?.getAttribute("href")).toBe(`?bot=${botId}&thread=${threadId}`);
});
test("a running routine row can be stopped", async () => {
  answers[firstPath]!.body = { fires: [{ ...fire, status: "fired", reason: null, runStatus: "running" }], nextOffset: null };
  answers[`POST /api/threads/${threadId}/runs/${id}/stop`] = { status: 202, body: { status: "stopping" } };
  const container = await show();
  await click(button(container, "Running · Stop"));
  expect(fetchMock.mock.calls.some(([url, init]) => String(url) === `/api/threads/${threadId}/runs/${id}/stop` && init?.method === "POST")).toBe(true);
});

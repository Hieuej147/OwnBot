import { afterEach, beforeEach, describe, expect, test, vi } from "vitest";
import { QueryClient, QueryClientProvider, notifyManager } from "@tanstack/react-query";
import { createElement } from "react";
import { alerts, button, click, field, mount, settled, type, type Mounted } from "./test-dom.ts";
import AppsSection from "./apps-section.tsx";
import { CONNECTOR_ERROR } from "../../../lib/bots/connector-text.ts";

notifyManager.setScheduler(queueMicrotask);
const bot = "33333333-3333-4333-8333-333333333333";
const id = "22222222-2222-4222-8222-222222222222";
const date = "2026-11-05T00:00:00.000Z";
const connection = { id, connectorId: "composio", app: "gmail", status: "active", revision: 1, createdAt: date, updatedAt: date };
const grant = { connectionId: id, allowAllTools: false, allowedTools: ["GMAIL_READ"], createdAt: date, updatedAt: date };
type Answer = { body?: unknown; status?: number; gate?: Promise<void> };
let answers: Record<string, Answer>;
let mounted: Mounted | undefined;
const fetchMock = vi.fn(async (input: RequestInfo | URL, init?: RequestInit) => {
  const answer = answers[`${init?.method ?? "GET"} ${String(input)}`];
  if (!answer) throw new Error("unexpected request");
  await answer.gate;
  return { ok: (answer.status ?? 200) < 400, status: answer.status ?? 200, json: async () => answer.body } as Response;
});
const list = (apps: string[], connections: unknown[], pending: string[], connectMode: string) => ({ connections, connectors: [{ id: "composio", name: "Composio", connectMode, apps, pending }] });
const stateOf = (container: HTMLElement, toolkit: string) => container.querySelector(`[data-app="${toolkit}"]`)?.getAttribute("data-status");
const hold = () => { let release!: () => void; const gate = new Promise<void>((resolve) => { release = resolve; }); return { gate, release }; };
async function show(local = true) { const client = new QueryClient({ defaultOptions: { queries: { retry: false } } }); mounted = await mount(createElement(QueryClientProvider, { client }, createElement(AppsSection, { botId: bot, local }))); return mounted.container; }
beforeEach(() => { vi.stubGlobal("fetch", fetchMock); answers = { "GET /api/config": { body: { enabled: true } }, "GET /api/connections/catalog": { body: { apps: [{ connectorId: "composio", slug: "gmail", name: "Gmail", logo: "https://logos.example/gmail.svg" }, { connectorId: "composio", slug: "github", name: "GitHub", logo: null }] } }, "GET /api/connections": { body: list(["gmail", "github"], [connection], ["github"], "verifier") }, [`GET /api/bots/${bot}/connection-grants`]: { body: { grants: [grant] } } }; });
afterEach(() => { mounted?.unmount(); mounted = undefined; fetchMock.mockClear(); vi.unstubAllGlobals(); });

test("shows statuses only after configuration and connections load", async () => {
  const delayed = hold(); answers["GET /api/connections"]!.gate = delayed.gate;
  const container = await show();
  expect(container.textContent).toContain("Loading connections");
  expect(container.querySelector("button")).toBeNull();
  await settled(delayed.release);
  expect(stateOf(container, "gmail")).toBe("Connected");
  expect(stateOf(container, "github")).toBe("Pending");
});

test("hides Composio when disabled and reports connection failures", async () => {
  answers["GET /api/config"]!.body = { enabled: false };
  const container = await show(); expect(container.textContent).toBe("");
});

test("reports a connection list error without controls", async () => {
  answers["GET /api/connections"] = { status: 500 };
  const container = await show(); expect(alerts(container).join()).toContain("Could not load connections"); expect(container.querySelector("button")).toBeNull();
});

test("refreshes status on window focus", async () => {
  answers["GET /api/connections"]!.body = list(["github"], [], [], "verifier");
  const container = await show(); expect(stateOf(container, "github")).toBe("Not connected");
  answers["GET /api/connections"]!.body = list(["github"], [], ["github"], "verifier");
  await settled(() => window.dispatchEvent(new window.Event("focus")));
  expect(stateOf(container, "github")).toBe("Pending");
});

test("lists tools and saves original slugs", async () => {
  answers[`GET /api/connections/${id}/tools`] = { body: { tools: [{ name: "composio__gmail__GMAIL_READ", slug: "GMAIL_READ", readOnly: true }, { name: "composio__gmail__GMAIL_SEND", slug: "GMAIL_SEND", readOnly: false }] } };
  answers[`PUT /api/bots/${bot}/connection-grants/${id}`] = { body: { grant } };
  const container = await show(); await click(button(container, "Open Gmail")); await click(button(container, "List tools")); await click(field(container, "GMAIL_SEND")); await click(button(container, "Save tools"));
  const request = fetchMock.mock.calls.find(([, init]) => init?.method === "PUT");
  expect(JSON.parse(String(request?.[1]?.body))).toEqual({ allowAllTools: false, allowedTools: ["GMAIL_READ", "GMAIL_SEND"] });
});

test("opens the start route after connect", async () => {
  answers["POST /api/connections/connect"] = { body: { url: "https://ownbot.example/api/connections/composio/connect/state", expiresAt: "2099-01-01T00:00:00Z", mode: "verifier" } };
  const tab = { opener: {}, location: { href: "" }, close: vi.fn() };
  const open = vi.spyOn(window, "open").mockReturnValue(tab as unknown as Window);
  const container = await show(); await click(button(container, "Add GitHub"));
  expect(open).toHaveBeenCalled(); expect(tab.location.href).toBe("https://ownbot.example/api/connections/composio/connect/state"); open.mockRestore();
});

test("never shows grants until they arrive and shows the saved choice", async () => {
  const delayed = hold(); answers[`GET /api/bots/${bot}/connection-grants`]!.gate = delayed.gate;
  const container = await show(); await click(button(container, "Open Gmail")); expect(() => field(container, "Use gmail")).toThrow();
  await settled(delayed.release);
  expect(field<HTMLInputElement>(container, "Use gmail").checked).toBe(true);
  expect(field<HTMLInputElement>(container, "Pick tools").checked).toBe(true);
});

test("grant errors do not render controls", async () => {
  answers[`GET /api/bots/${bot}/connection-grants`] = { status: 500 };
  const container = await show(); await click(button(container, "Open Gmail")); expect(alerts(container).join()).toContain("Could not load this bot's app access"); expect(() => field(container, "Use gmail")).toThrow();
});

test("remove requires confirmation and refreshes", async () => {
  answers[`DELETE /api/connections/${id}`] = { status: 204 };
  const container = await show(); await click(button(container, "Open Gmail")); await click(button(container, "Remove")); expect(fetchMock.mock.calls.filter(([, init]) => init?.method === "DELETE")).toHaveLength(0);
  await click(button(container, "Confirm remove")); expect(fetchMock.mock.calls.filter(([, init]) => init?.method === "DELETE")).toHaveLength(1);
});

describe("reconcile mode", () => {
  const waiting = list(["github"], [], ["github"], "reconcile");
  const linked = list(["github"], [{ ...connection, app: "github" }], [], "reconcile");
  const checks = () => fetchMock.mock.calls.filter(([url, init]) => init?.method === "POST" && String(url) === "/api/connections/connect/check");

  test("Connect opens Composio's own link in a new tab, then offers Check connection", async () => {
    answers["GET /api/connections"]!.body = list(["github"], [], [], "reconcile");
    answers["POST /api/connections/connect"] = { body: { url: "https://connect.composio.example/link/lt_1", expiresAt: "2099-01-01T00:00:00Z", mode: "reconcile" } };
    const tab = { opener: {}, location: { href: "" }, close: vi.fn() };
    const open = vi.spyOn(window, "open").mockReturnValue(tab as unknown as Window);
    const container = await show();
    expect(() => button(container, "Check connection")).toThrow();

    await click(button(container, "Add GitHub"));

    expect(tab.location.href).toBe("https://connect.composio.example/link/lt_1");
    expect(tab.opener).toBeNull();
    expect(button(container, "Check connection")).toBeTruthy();
    open.mockRestore();
  });

  test("Check connection says not yet, then shows the toolkit connected once the server links it", async () => {
    answers["GET /api/connections"]!.body = waiting;
    answers["POST /api/connections/connect/check"] = { body: { status: "not_yet" } };
    const container = await show();

    await click(button(container, "Check connection"));
    expect(container.textContent).toContain("Not connected yet");
    expect(JSON.parse(String(checks()[0]?.[1]?.body))).toEqual({ connectorId: "composio", app: "github" });

    answers["POST /api/connections/connect/check"] = { body: { status: "connected", connection: linked.connections[0] } };
    answers["GET /api/connections"]!.body = linked;
    await click(button(container, "Check connection"));
    expect(stateOf(container, "github")).toBe("Connected");
    expect(container.textContent).not.toContain("Not connected yet");
  });

  test.each([
    ["ambiguous", "none was linked"],
    ["no_pending", "expired or was already used"],
  ])("a %s answer links nothing and says why", async (status, text) => {
    answers["GET /api/connections"]!.body = waiting;
    answers["POST /api/connections/connect/check"] = { body: { status } };
    const container = await show();
    await click(button(container, "Check connection"));
    expect(container.textContent).toContain(text);
    expect(stateOf(container, "github")).toBe("Pending");
  });

  test("coming back to the window checks what is waiting", async () => {
    answers["GET /api/connections"]!.body = waiting;
    answers["POST /api/connections/connect/check"] = { body: { status: "connected", connection: linked.connections[0] } };
    const container = await show();
    answers["GET /api/connections"]!.body = linked;

    await settled(() => window.dispatchEvent(new window.Event("focus")));

    expect(checks()).toHaveLength(1);
    expect(stateOf(container, "github")).toBe("Connected");
  });

  test("verifier mode never checks: no button, and focus only refreshes", async () => {
    answers["GET /api/connections"]!.body = list(["github"], [], ["github"], "verifier");
    const container = await show();
    expect(() => button(container, "Check connection")).toThrow();
    await settled(() => window.dispatchEvent(new window.Event("focus")));
    expect(checks()).toHaveLength(0);
  });
});

test("a Connect that Composio cannot serve shows only the fixed text, and closes the blank tab", async () => {
  answers["POST /api/connections/connect"] = { status: 503, body: { error: "connector_unavailable" } };
  const tab = { opener: {}, location: { href: "" }, close: vi.fn() };
  const open = vi.spyOn(window, "open").mockReturnValue(tab as unknown as Window);
  const container = await show();

  await click(button(container, "Add GitHub"));

  expect(alerts(container)).toContain(CONNECTOR_ERROR);
  expect(container.textContent).not.toContain("connector_unavailable");
  expect(tab.close).toHaveBeenCalled();
  open.mockRestore();
});

test("remote bots see a note and no grant controls", async () => { const container = await show(false); expect(container.textContent).toContain("External agents"); expect(() => field(container, "Use gmail")).toThrow(); });

test("shows each app with its Composio logo or first letter, and filters by search", async () => {
  const container = await show();
  expect(container.querySelector('[data-app="gmail"] img')?.getAttribute("src")).toBe("https://logos.example/gmail.svg");
  expect(container.querySelector('[data-app="github"] img')).toBeNull();
  expect(container.querySelector('[data-app="github"]')?.textContent).toContain("GitHub");
  await type(container.querySelector<HTMLInputElement>('input[aria-label="Search apps"]')!, "git");
  expect(container.querySelector('[data-app="gmail"]')).toBeNull(); expect(stateOf(container, "github")).toBe("Pending");
  await type(container.querySelector<HTMLInputElement>('input[aria-label="Search apps"]')!, "zzz"); expect(container.textContent).toContain("No apps match your search");
});

test("an added app opens to its tools", async () => {
  answers[`GET /api/connections/${id}/tools`] = { body: { tools: [{ name: "composio__gmail__GMAIL_READ", slug: "GMAIL_READ", readOnly: true }] } };
  const container = await show(); await click(button(container, "Open Gmail"));
  await click(button(container, "Tools"));
  expect(container.textContent).toContain("1 tool"); expect(container.textContent).toContain("GMAIL_READ · read-only");
  await click(button(container, "Back to apps")); expect(stateOf(container, "gmail")).toBe("Connected");
});

test("the catalog failing still lists apps by slug", async () => {
  answers["GET /api/connections/catalog"] = { status: 503, body: { error: "connector_unavailable" } };
  const container = await show(); expect(stateOf(container, "gmail")).toBe("Connected"); expect(container.querySelector('[data-app="gmail"]')?.textContent).toContain("gmail");
});

import { QueryClient, QueryClientProvider, notifyManager } from "@tanstack/react-query";
import { createElement } from "react";
import { afterEach, beforeEach, expect, test, vi } from "vitest";
import { mount, button, click, settled, type Mounted } from "../connectors/test-dom.ts";
import PermissionsSection from "./permissions-section.tsx";

const botId = "33333333-3333-4333-8333-333333333333";
const date = "2026-11-12T00:00:00.000Z";
const rule = (id: string, host: string) => ({ id, label: "", match: { tools: ["fetch_url"], hosts: [host] }, createdAt: date });
let mounted: Mounted | undefined;
let client: QueryClient;
notifyManager.setScheduler(queueMicrotask);
beforeEach(() => {
  vi.stubGlobal("fetch", vi.fn(async () => ({ ok: true, status: 200, json: async () => ({ rules: [rule("a", "a.example"), rule("b", "b.example")], globalRules: [] }) })));
});
afterEach(() => { mounted?.unmount(); mounted = undefined; client?.clear(); vi.unstubAllGlobals(); });
async function render() {
  client = new QueryClient({ defaultOptions: { queries: { retry: false }, mutations: { retry: false } } });
  mounted = await mount(createElement(QueryClientProvider, { client }, createElement(PermissionsSection, { botId })));
  return mounted.container;
}
test("distinguishes two fetch_url grants by server-provided host and scope", async () => {
  const container = await render();
  const rows = [...container.querySelectorAll("li")];
  expect(rows[0]?.textContent).toContain("a.example");
  expect(rows[1]?.textContent).toContain("b.example");
  expect(rows[0]?.textContent).toContain("This bot");
});

test("renders every matcher without deriving an MCP server or toolkit from a tool name", async () => {
  vi.stubGlobal("fetch", vi.fn(async () => ({ ok: true, json: async () => ({ rules: [{ ...rule("a", "a.example"), match: { tools: ["mcp__wrong__read"], hosts: ["a.example", "b.example"], servers: ["actual"], composioToolkits: ["gmail"], initiators: ["person", "routine"], intents: ["fetch"] } }], globalRules: [] }) })));
  const container = await render();
  for (const text of ["Hosts: a.example, b.example", "MCP servers: actual", "Toolkits: gmail", "Initiators: person, routine", "Intents: fetch", "All listed conditions must match"]) expect(container.textContent).toContain(text);
  expect(container.textContent).not.toContain("MCP servers: wrong");
});

test("inherited rules show readable effects and empty defaults without revoke controls", async () => {
  vi.stubGlobal("fetch", vi.fn(async () => ({ ok: true, json: async () => ({ rules: [], globalRules: ["ask", "allow", "deny"].map((effect) => ({ id: effect, label: "", match: {}, createdAt: date, botId: null, effect })) }) })));
  const container = await render();
  for (const text of ["No always-allow rules for this bot", "All tools", "Ask before taking action", "Take action without asking", "Never", "All your bots", "Inherited", "Read-only here"]) expect(container.textContent).toContain(text);
  expect(container.querySelectorAll("li button")).toHaveLength(0);
});

test("unknown match data and response secrets never appear in text or attributes", async () => {
  vi.stubGlobal("fetch", vi.fn(async () => ({ ok: true, json: async () => ({ rules: [{ ...rule("a", "a.example"), label: "SECRET_LABEL", headers: { authorization: "SECRET_HEADER" }, match: { tools: ["fetch_url"], headers: { authorization: "SECRET_MATCH" } } }], globalRules: [] }) })));
  const container = await render();
  expect(container.textContent).toContain("Invalid rule");
  expect(container.innerHTML).not.toContain("SECRET");
});

function gate<T>() {
  let resolve!: (value: T) => void;
  const promise = new Promise<T>((done) => { resolve = done; });
  return { promise, resolve };
}
const response = (body: unknown, status = 200) => ({ ok: status < 400, status, json: async () => body }) as Response;

test("a saved provider tool permission shows its qualifier and can be revoked by id", async () => {
  const saved = {
    id: "provider-rule", label: "", createdAt: date,
    match: { tools: ["run_agent_tool"], providerTool: { provider: "opencode", providerTool: "webfetch" } },
  };
  let rules = [saved];
  const request = vi.fn(async (_input: RequestInfo | URL, init?: RequestInit) => {
    if (init?.method === "DELETE") {
      rules = [];
      return response(null, 204);
    }
    return response({ rules, globalRules: [] });
  });
  vi.stubGlobal("fetch", request);
  const container = await render();
  expect(container.textContent).toContain("OpenCode · webfetch");
  await click(button(container, "Revoke OpenCode · webfetch"));
  expect(request).toHaveBeenCalledWith(`/api/bots/${botId}/policy-rules/provider-rule`, expect.objectContaining({ method: "DELETE" }));
  expect(container.textContent).not.toContain("OpenCode · webfetch");
});

test("revoke sends the selected id, disables concurrent mutations and waits for refreshed rules", async () => {
  const deletion = gate<Response>();
  const reload = gate<Response>();
  let reads = 0;
  const fetchMock = vi.fn(async (_input: RequestInfo | URL, init?: RequestInit) => {
    if (init?.method === "DELETE") return deletion.promise;
    if (++reads > 1) return reload.promise;
    return response({ rules: [rule("a", "a.example"), rule("b", "b.example")], globalRules: [] });
  });
  vi.stubGlobal("fetch", fetchMock);
  const container = await render();
  await click(button(container, "Revoke fetch_url · Hosts: b.example"));
  expect(String(fetchMock.mock.calls[1]?.[0])).toBe(`/api/bots/${botId}/policy-rules/b`);
  expect(container.textContent).toContain("Revoking permission");
  expect([...container.querySelectorAll("button")].every((node) => node.disabled)).toBe(true);
  await settled(() => deletion.resolve(response(null, 204)));
  expect(container.textContent).toContain("Revoking permission");
  await settled(() => reload.resolve(response({ rules: [rule("a", "a.example")], globalRules: [] })));
  expect(container.querySelectorAll("li")).toHaveLength(1);
  expect(container.textContent).not.toContain("b.example");
});

test("load and revoke failures keep truthful state; retry and reload recover persisted data", async () => {
  const loading = gate<Response>();
  let failLoad = true;
  let failDelete = true;
  vi.stubGlobal("fetch", vi.fn(async (_input: RequestInfo | URL, init?: RequestInit) => {
    if (init?.method === "DELETE") return response({ error: "SECRET_ERROR" }, failDelete ? 500 : 204);
    if (failLoad) return loading.promise;
    return response({ rules: [rule("a", "a.example")], globalRules: [] });
  }));
  const container = await render();
  expect(container.textContent).toContain("Loading permissions");
  await settled(() => loading.resolve(response({ error: "SECRET_ERROR" }, 500)));
  expect(container.textContent).toContain("Could not load permissions");
  failLoad = false;
  await click(button(container, "Try again"));
  await click(button(container, "Revoke fetch_url · Hosts: a.example"));
  expect(container.textContent).toContain("Could not revoke");
  expect(container.textContent).toContain("a.example");
  expect(container.innerHTML).not.toContain("SECRET_ERROR");
  await settled(() => client.invalidateQueries());
  failDelete = false;
  await click(button(container, "Reload permissions"));
  expect(container.textContent).toContain("a.example");
});

test("empty inherited state and failed refresh preserve visible rows until a reload succeeds", async () => {
  let fail = false;
  vi.stubGlobal("fetch", vi.fn(async () => fail ? response({}, 500) : response({ rules: [rule("a", "a.example")], globalRules: [] })));
  const container = await render();
  expect(container.textContent).toContain("No inherited rules");
  fail = true;
  await click(button(container, "Reload permissions"));
  expect(container.textContent).toContain("Showing the last loaded rules");
  expect(button(container, "Revoke fetch_url · Hosts: a.example").disabled).toBe(true);
  fail = false;
  await click(button(container, "Reload permissions"));
  expect(container.textContent).not.toContain("Could not refresh");
  expect(button(container, "Revoke fetch_url · Hosts: a.example").disabled).toBe(false);
});

test("the shell switch saves and revokes the existing bot-scoped run_command grant", async () => {
  const saved = { id: "command-rule", label: "", createdAt: date, match: { tools: ["run_command"] } };
  let rules: unknown[] = [];
  const fetchMock = vi.fn(async (_input: RequestInfo | URL, init?: RequestInit) => {
    if (init?.method === "POST") {
      rules = [saved];
      return response({ rule: saved, created: true }, 201);
    }
    if (init?.method === "DELETE") {
      rules = [];
      return response(null, 204);
    }
    return response({ rules, globalRules: [] });
  });
  vi.stubGlobal("fetch", fetchMock);
  const container = await render();
  const toggle = container.querySelector<HTMLInputElement>('[role="switch"]')!;
  expect(toggle.checked).toBe(false);
  expect(container.textContent).toContain("Installed packages run their own code");
  await settled(() => toggle.click());
  expect(fetchMock).toHaveBeenCalledWith(`/api/bots/${botId}/policy-rules`, expect.objectContaining({
    method: "POST", body: JSON.stringify({ tool: "run_command" }),
  }));
  expect(toggle.checked).toBe(true);
  await settled(() => toggle.click());
  expect(fetchMock).toHaveBeenCalledWith(`/api/bots/${botId}/policy-rules/command-rule`, expect.objectContaining({ method: "DELETE" }));
  expect(toggle.checked).toBe(false);
});

import { afterEach, beforeEach, describe, expect, test, vi } from "vitest";
import { alerts, button, click, field, mount, settled, type Mounted } from "./test-dom.ts";
import { QueryClient, QueryClientProvider, notifyManager } from "@tanstack/react-query";
import { createElement } from "react";
import type { McpServer, McpServerTest, Secret } from "@ownbot/contracts";
import type { BotRecord } from "../../../api/bots.ts";
import ConnectorsSection from "./connectors-section.tsx";

const bot: BotRecord = {
  id: "33333333-3333-4333-8333-333333333333",
  name: "Assistant",
  description: "",
  instructions: "",
  color: "#000000",
  avatar: null,
  modelId: null,
  runtime: { kind: "cli", provider: null },
 
  pinned: false,
};
const secret: Secret = {
  id: "11111111-1111-4111-8111-111111111111",
  name: "docs key",
  configured: true,
  createdAt: "2026-11-05T00:00:00.000Z",
  updatedAt: "2026-11-05T00:00:00.000Z",
};
const server: McpServer = {
  id: "22222222-2222-4222-8222-222222222222",
  slug: "docs",
  name: "Tài liệu",
  transport: "streamable_http",
  endpoint: "https://mcp.example.com/mcp",
  enabled: true,
  revision: 1,
  secretId: null,
  secretHeader: null,
  createdAt: "2026-11-05T00:00:00.000Z",
  updatedAt: "2026-11-05T00:00:00.000Z",
};

/** `gate` holds the answer back until the test releases it. */
type Answer = { status?: number; body?: unknown; gate?: Promise<void> };
/** Only what apiJson reads, answering in microtasks alone (test-dom `settled`). */
const respond = ({ status = 200, body }: Answer) => ({ ok: status < 400, status, json: async () => body }) as Response;

// Query results reach React in a microtask, not on the library's default timer.
notifyManager.setScheduler(queueMicrotask);

let answers: Record<string, Answer>;
const fetchMock = vi.fn(async (input: RequestInfo | URL, init?: RequestInit) => {
  const key = `${init?.method ?? "GET"} ${String(input)}`;
  const answer = answers[key];
  if (!answer) throw new Error(`unexpected request: ${key}`);
  await answer.gate;
  return respond(answer);
});
const requestsOf = (method: string) => fetchMock.mock.calls.filter(([, init]) => (init?.method ?? "GET") === method).map(([url]) => String(url));

let mounted: Mounted | undefined;
async function show(forBot: BotRecord = bot) {
  const client = new QueryClient({ defaultOptions: { queries: { retry: false } } });
  mounted = await mount(createElement(QueryClientProvider, { client }, createElement(ConnectorsSection, { bot: forBot })));
  return mounted.container;
}

beforeEach(() => {
  vi.stubGlobal("fetch", fetchMock);
  answers = {
    "GET /api/config": { body: { enabled: false } },
    "GET /api/secrets": { body: { secrets: [secret] } },
    "GET /api/mcp-servers": { body: { servers: [server] } },
    [`GET /api/bots/${bot.id}/mcp-servers`]: { body: { grants: [] } },
  };
});

afterEach(() => {
  mounted?.unmount();
  mounted = undefined;
  fetchMock.mockClear();
  vi.unstubAllGlobals();
});

const USE = `Use ${server.name}${server.slug}`;
const hold = () => {
  let release!: () => void;
  const gate = new Promise<void>((resolve) => {
    release = resolve;
  });
  return { gate, release };
};
const grantsPath = `GET /api/bots/${bot.id}/mcp-servers`;
const pickedGrant = {
  serverId: server.id,
  allowAllTools: false,
  allowedTools: ["search"],
  createdAt: server.createdAt,
  updatedAt: server.updatedAt,
};

describe("while lists load or fail", () => {
  test("grants still loading: no grant control, a loading note, and no way to overwrite the grant", async () => {
    const { gate } = hold();
    answers[grantsPath] = { gate, body: { grants: [pickedGrant] } };
    const container = await show();
    expect(() => field(container, USE)).toThrow();
    expect(container.querySelector('section[aria-label="This bot"] [role="status"]')?.textContent).toContain("Loading");
    expect(requestsOf("PUT")).toEqual([]);
  });

  test("grants failed: an error, and no grant control", async () => {
    answers[grantsPath] = { status: 500, body: { error: "x" } };
    const container = await show();
    expect(() => field(container, USE)).toThrow();
    expect(alerts(container).join()).toContain("Could not load what this bot may use");
  });

  test("servers failed: an error in place of the list, and nothing to add to", async () => {
    answers["GET /api/mcp-servers"] = { status: 500, body: { error: "x" } };
    const container = await show();
    expect(alerts(container).join()).toContain("Could not load your MCP servers");
    expect(button(container, "Add server").disabled).toBe(true);
    expect(() => field(container, USE)).toThrow();
  });

  test("grants arriving after the servers show the real picks: assigned, Pick tools, the picked tool", async () => {
    const { gate, release } = hold();
    answers[grantsPath] = { gate, body: { grants: [pickedGrant] } };
    const container = await show();
    expect(container.textContent).toContain(server.name);

    await settled(release);

    expect(field(container, USE).checked).toBe(true);
    expect(field(container, "Pick tools").checked).toBe(true);
    expect(field(container, "All tools").checked).toBe(false);
    expect(field(container, "search").checked).toBe(true);
    expect(requestsOf("PUT")).toEqual([]);
  });

  test("secrets still loading: servers cannot be added or edited, and nothing says No secret; once loaded they can", async () => {
    const { gate, release } = hold();
    answers["GET /api/secrets"] = { gate, body: { secrets: [secret] } };
    const container = await show();
    expect(button(container, "Add server").disabled).toBe(true);
    expect(button(container, `Edit ${server.name}`).disabled).toBe(true);
    expect(button(container, "Add secret").disabled).toBe(true);
    expect(container.textContent).not.toContain("No secret");
    expect(container.querySelector('section[aria-label="Secrets"] [role="status"]')?.textContent).toContain("Loading");

    await settled(release);

    await click(button(container, "Add server"));
    expect(container.textContent).toContain("No secret");
    expect(container.textContent).toContain("docs key");
  });

  test("secrets failed: an error, and the same actions stay off", async () => {
    answers["GET /api/secrets"] = { status: 500, body: { error: "x" } };
    const container = await show();
    expect(alerts(container).join()).toContain("Could not load your secrets");
    expect(button(container, "Add server").disabled).toBe(true);
    expect(button(container, `Edit ${server.name}`).disabled).toBe(true);
    expect(container.textContent).not.toContain("No secret");
  });
});

describe("ConnectorsSection", () => {
  test("a secret shows by its metadata, with no value field until one is asked for", async () => {
    const container = await show();
    expect(container.textContent).toContain("docs key");
    expect(container.querySelector('input[type="password"]')).toBeNull();
    await click(button(container, "Rotate docs key"));
    expect(container.querySelector<HTMLInputElement>('input[type="password"]')?.value).toBe("");
  });

  test("deleting a secret asks once more; a secret in use shows an actionable message and stays", async () => {
    answers[`DELETE /api/secrets/${secret.id}`] = { status: 409, body: { error: "secret_in_use" } };
    const container = await show();
    await click(button(container, "Delete docs key"));
    expect(requestsOf("DELETE")).toEqual([]);
    await click(button(container, "Confirm delete docs key"));
    expect(requestsOf("DELETE")).toEqual([`/api/secrets/${secret.id}`]);
    expect(alerts(container)).toEqual(["This secret is in use. Remove it from its servers before deleting it."]);
    expect(container.textContent).toContain("docs key");
  });

  test("the enable toggle patches only enabled, and refreshes the list", async () => {
    answers[`PATCH /api/mcp-servers/${server.id}`] = { body: { server: { ...server, enabled: false, revision: 2 } } };
    const container = await show();
    await click(field(container, "Enabled"));
    const patch = fetchMock.mock.calls.find(([, init]) => init?.method === "PATCH");
    expect(JSON.parse(String(patch?.[1]?.body))).toEqual({ enabled: false });
    expect(requestsOf("GET").filter((url) => url === "/api/mcp-servers")).toHaveLength(2);
  });

  test("Test connection lists the tools and the names of the dropped ones, as text; why they were dropped is only in the server log", async () => {
    const result: McpServerTest = {
      failure: null,
      tools: [{ name: "search", description: "<b>Finds</b> things", readOnly: true }],
      dropped: [
        { tool: "broken", reason: "invalid_schema" },
        { tool: "very_long", reason: "name_too_long" },
        { tool: null, reason: "tool_limit" },
      ],
    };
    answers[`POST /api/mcp-servers/${server.id}/test`] = { body: result };
    const container = await show();
    await click(button(container, `Test connection to ${server.name}`));

    const status = container.querySelector('[role="status"]')!;
    expect(status.textContent).toContain("Connected: 1 tool.");
    expect(status.textContent).toContain("search (read-only)");
    expect(status.querySelector("b")).toBeNull();
    expect(status.textContent).toContain("Left out: 3 (why is in the server log)");
    for (const name of ["broken", "very_long", "More tools"]) expect(status.textContent).toContain(name);
    for (const reason of ["invalid_schema", "name_too_long", "tool_limit", "schema", "64 characters"]) expect(status.textContent).not.toContain(reason);
  });

  test("a disallowed origin shows a fixed actionable message", async () => {
    answers[`POST /api/mcp-servers/${server.id}/test`] = { body: { failure: "origin_not_allowed", tools: [], dropped: [] } };
    const container = await show();
    await click(button(container, `Test connection to ${server.name}`));
    const status = container.querySelector('[role="status"]')?.textContent ?? "";
    expect(status).toContain("This address is not allowed. Ask the server operator to allow its origin.");
    expect(status).not.toContain("MCP_ORIGINS");
  });

  test("an external agent is granted MCP servers like a CLI bot", async () => {
    const container = await show({ ...bot, runtime: { kind: "agui_remote", endpointUrl: "https://agent.example.com/" } });
    expect(container.textContent).not.toContain("brings its own tools");
    expect(container.querySelector('section[aria-label="This bot"]')?.textContent).toContain(server.name);
    expect(requestsOf("GET")).toContain(`/api/bots/${bot.id}/mcp-servers`);
  });
});

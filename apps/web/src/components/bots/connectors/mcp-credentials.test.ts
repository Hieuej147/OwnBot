import { afterEach, expect, test, vi } from "vitest";
import { notifyManager } from "@tanstack/react-query";
import { button, click, field, mountComponent, submit, type, type Mounted } from "./test-dom.ts";
import McpCredentials from "./mcp-credentials.tsx";

notifyManager.setScheduler(queueMicrotask);
let mounted: Mounted | undefined;
afterEach(() => {
  mounted?.unmount();
  mounted = undefined;
  vi.unstubAllGlobals();
});

test("connects and disconnects a granted server with a write-only personal token", async () => {
  const serverId = "22222222-2222-4222-8222-222222222222";
  const token = "Bearer browser-fixture-token";
  let connected = false;
  const request = vi.fn(async (_url: RequestInfo | URL, init?: RequestInit) => {
    if (init?.method === "PUT") connected = true;
    if (init?.method === "DELETE") connected = false;
    return {
      ok: true, status: init?.method && init.method !== "GET" ? 204 : 200,
      json: async () => ({ connections: [{
        serverId, serverRevision: 3, name: "Documents", enabled: true, connected, configuredCredentialAvailable: false,
      }] }),
    } as Response;
  });
  vi.stubGlobal("fetch", request);

  mounted = await mountComponent(McpCredentials, {});
  const { container } = mounted;
  await click(button(container, "Connect your account"));
  const input = field(container, "API token");
  expect(input.type).toBe("password");
  await type(input, token);
  await submit(container);
  const updates = request.mock.calls.filter(([, init]) => init?.method === "PUT");
  expect(updates).toHaveLength(1);
  expect(updates[0]?.[0]).toBe(`/api/mcp-servers/${serverId}/credential`);
  expect(JSON.parse(String(updates[0]?.[1]?.body))).toEqual({ value: token, serverRevision: 3 });
  expect(container.textContent).toContain("Personal account connected");
  expect(container.innerHTML).not.toContain(token);

  await click(button(container, "Disconnect"));
  expect(request.mock.calls.some(([url, init]) => url === `/api/mcp-servers/${serverId}/credential` && init?.method === "DELETE")).toBe(true);
  expect(container.textContent).toContain("Personal account required");
});

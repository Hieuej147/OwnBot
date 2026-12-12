import { afterEach, expect, test, vi } from "vitest";
import { deleteBindingMemory, listBindingMemories, loadMessagingSettings } from "./messaging";

afterEach(() => { vi.unstubAllGlobals(); });

test("loads messaging settings and addresses memories by bot and binding", async () => {
  const memory = { id: "bd183392-2e5e-4f13-89ef-dc24311110e0", text: "Use metric units", createdAt: "2026-11-29T00:00:00Z" };
  const fetch = vi.fn(async (url: string, init?: RequestInit) => {
    if (init?.method === "DELETE") return new Response(null, { status: 204 });
    if (url.endsWith("/integrations")) return Response.json({ providers: ["slack"], integrations: [] });
    if (url.endsWith("/bindings")) return Response.json({ bindings: [] });
    if (url.endsWith("/deliveries")) return Response.json({ deliveries: [] });
    return Response.json({ memories: [memory] });
  });
  vi.stubGlobal("fetch", fetch);

  const botId = "bot/one";
  const bindingId = "binding/two";
  const base = "/api/bots/bot%2Fone/messaging";
  expect(await loadMessagingSettings(botId)).toEqual({
    metadata: { providers: ["slack"], integrations: [] }, bindings: [], deliveries: [],
  });
  expect(fetch.mock.calls.slice(0, 3).map(([url]) => url)).toEqual([
    `${base}/integrations`, `${base}/bindings`, `${base}/deliveries`,
  ]);
  expect(await listBindingMemories(botId, bindingId)).toEqual([memory]);
  await deleteBindingMemory(botId, bindingId, memory.id);
  expect(fetch).toHaveBeenNthCalledWith(4, `${base}/bindings/binding%2Ftwo/memories`, expect.any(Object));
  expect(fetch).toHaveBeenLastCalledWith(`${base}/bindings/binding%2Ftwo/memories/${memory.id}`, expect.objectContaining({ method: "DELETE" }));
});

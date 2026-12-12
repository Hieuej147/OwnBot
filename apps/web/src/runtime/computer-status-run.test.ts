import { createElement } from "react";
import { useAui } from "@assistant-ui/react";
import { QueryClient, QueryClientProvider, useQuery } from "@tanstack/react-query";
import { afterEach, expect, test, vi } from "vitest";
import { configureApiClient } from "../api/client";
import { button, click, mount, type Mounted } from "../components/bots/connectors/test-dom";
import ChatWorkspace from "../components/chat/chat-workspace";
import { computerStatusKey } from "../lib/panel/computer-queries";

let mounted: Mounted | undefined;
let restore: ReturnType<typeof configureApiClient> | undefined;
afterEach(() => {
  mounted?.unmount();
  if (restore) configureApiClient(restore);
});

test("a run refreshes the open computer status without waiting for its poll", async () => {
  const queries = new QueryClient({ defaultOptions: { queries: { retry: false } } });
  const botId = "00000000-0000-4000-8000-000000000002";
  const threadId = "00000000-0000-4000-8000-000000000003";
  const date = new Date(0).toISOString();
  const thread = { id: threadId, botId, title: "Thread", createdAt: date, updatedAt: date, archivedAt: null };
  let state = "off";
  const readStatus = vi.fn(async () => state);
  restore = configureApiClient({ fetch: async (input, init) => {
    const path = new URL(String(input), "http://localhost").pathname;
    if (path.endsWith("/messages")) return Response.json({ messages: [], headId: null, activeRun: null });
    if (path.endsWith("/threads")) return Response.json({ threads: [thread] });
    if (path.endsWith(threadId)) return Response.json({ thread });
    if (init?.method === "POST") {
      const { runId } = JSON.parse(String(init.body)) as { runId: string };
      state = "running";
      const events = [{ type: "RUN_STARTED", threadId, runId }, { type: "RUN_FINISHED", threadId, runId }];
      return new Response(events.map((event) => `data: ${JSON.stringify(event)}\n\n`).join(""), {
        headers: { "content-type": "text/event-stream" },
      });
    }
    return new Response(null, { status: 404 });
  } });
  function Probe() {
    const aui = useAui();
    const { data } = useQuery({ queryKey: computerStatusKey(botId), queryFn: readStatus });
    return createElement("button", { onClick: () => {
      aui.composer().setText("Start");
      aui.composer().send();
    } }, data);
  }
  mounted = await mount(createElement(QueryClientProvider, { client: queries },
    createElement(ChatWorkspace, { botId, initialThreadId: threadId, children: createElement(Probe) }),
  ));
  await vi.waitFor(() => expect(mounted!.container.textContent).toBe("off"));
  await click(button(mounted.container, "off"));
  await vi.waitFor(() => expect(mounted!.container.textContent).toBe("running"));
  expect(readStatus).toHaveBeenCalledTimes(2);
  queries.clear();
});

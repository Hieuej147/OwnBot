import { act, createElement } from "react";
import { afterEach, expect, test, vi } from "vitest";
import { AssistantRuntimeProvider, ThreadPrimitive, useAuiState, type AssistantRuntime } from "@assistant-ui/react";
import { useAgUiRuntime } from "@assistant-ui/react-ag-ui";
import { historyRepository } from "@ownbot/client-core";
import type { ThreadHistoryMessage } from "@ownbot/contracts";
import { mount, type Mounted } from "../bots/connectors/test-dom";
import { configureApiClient } from "../../api/client";
import { createBotAgent } from "../../lib/chat/bot-agent";
import { TranscriptPartsProvider, useHiddenAssistantMessage, useMessageActions } from "./tool-card";

const threadId = "00000000-0000-4000-8000-000000000001";
const rendered = new Map<string, number>();
let mounted: Mounted | undefined;
let restore: ReturnType<typeof configureApiClient> | undefined;
afterEach(() => {
  mounted?.unmount();
  mounted = undefined;
  if (restore) configureApiClient(restore);
  rendered.clear();
});

/** A message row that reads its layout from the transcript, as the real one does. */
function Row() {
  const id = useAuiState((state) => state.message.id);
  useMessageActions();
  useHiddenAssistantMessage();
  rendered.set(id, (rendered.get(id) ?? 0) + 1);
  return null;
}
const row = () => createElement(Row);

test("a streamed token redraws only the message it lands in, not every row that reads the transcript layout", async () => {
  let push: ((delta: string) => void) | undefined;
  let end: (() => void) | undefined;
  restore = configureApiClient({ fetch: async (_input, init) => {
    const { runId } = JSON.parse(typeof init?.body === "string" ? init.body : "{}") as { runId: string };
    const encoder = new TextEncoder();
    const body = new ReadableStream<Uint8Array>({ start(controller) {
      const send = (frame: object) => controller.enqueue(encoder.encode(`data: ${JSON.stringify(frame)}\n\n`));
      send({ type: "RUN_STARTED", threadId, runId });
      send({ type: "TEXT_MESSAGE_START", messageId: "live", role: "assistant" });
      push = (delta) => send({ type: "TEXT_MESSAGE_CONTENT", messageId: "live", delta });
      end = () => {
        send({ type: "TEXT_MESSAGE_END", messageId: "live" });
        send({ type: "RUN_FINISHED", threadId, runId });
        controller.close();
      };
    } });
    return new Response(body, { headers: { "content-type": "text/event-stream" } });
  } });
  const agent = createBotAgent({ botId: "bot", resolveThreadId: async () => threadId });
  let runtime: AssistantRuntime | undefined;
  function Transcript() {
    runtime = useAgUiRuntime({ agent });
    return createElement(AssistantRuntimeProvider, { runtime },
      createElement(TranscriptPartsProvider, { children: createElement(ThreadPrimitive.Messages, { children: row }) }));
  }
  mounted = await mount(createElement(Transcript));
  const createdAt = new Date(0).toISOString();
  const history: ThreadHistoryMessage[] = Array.from({ length: 10 }, (_, index) => ({
    id: `00000000-0000-4000-8000-0000000001${String(index).padStart(2, "0")}`,
    parentId: index ? `00000000-0000-4000-8000-0000000001${String(index - 1).padStart(2, "0")}` : null,
    role: index % 2 ? "assistant" : "user", content: `Message ${index}`, createdAt, reactions: [],
  }));
  await act(async () => runtime!.thread.import(historyRepository({ messages: history, headId: history.at(-1)!.id, activeRun: null })));
  await act(async () => { runtime!.thread.append("Next question"); });
  await vi.waitFor(() => expect(push).toBeDefined());
  await act(async () => { push!("Hel"); await new Promise((resolve) => setTimeout(resolve, 0)); });
  const before = new Map(rendered);

  for (const delta of ["lo", ",", " world"]) {
    await act(async () => { push!(delta); await new Promise((resolve) => setTimeout(resolve, 0)); });
  }

  await vi.waitFor(() => expect(runtime!.thread.getState().messages.at(-1)?.content).toEqual([{ type: "text", text: "Hello, world" }]));
  expect(history.filter(({ id }) => rendered.get(id) !== before.get(id)).map(({ id }) => id)).toEqual([]);
  await act(async () => { end!(); await new Promise((resolve) => setTimeout(resolve, 0)); });
});

import { afterEach, expect, test, vi } from "vitest";
import { createElement } from "react";
import { AssistantRuntimeProvider, useAuiState, useExternalStoreRuntime, type ThreadMessage } from "@assistant-ui/react";
import { QueryClient, QueryClientProvider } from "@tanstack/react-query";
import { MemoryRouter } from "react-router-dom";
import { mount, settled, type Mounted } from "../bots/connectors/test-dom";
import ContextTimeline from "./context-dividers";

const rendered = vi.hoisted(() => new Map<string, number>());
vi.mock("./message", () => ({
  default: function CountedMessage() {
    // Selects only its id: it draws again only when the transcript hands it a new element.
    const id = useAuiState((state) => state.message.id);
    rendered.set(id, (rendered.get(id) ?? 0) + 1);
    return null;
  },
}));

let mounted: Mounted | undefined;
afterEach(() => {
  mounted?.unmount();
  mounted = undefined;
  rendered.clear();
});

const createdAt = new Date(0);
function history(count: number): ThreadMessage[] {
  return Array.from({ length: count }, (_, index) => index % 2
    ? { id: `m${index}`, role: "assistant", createdAt, content: [{ type: "text", text: `Reply ${index}` }],
      status: { type: "complete", reason: "stop" }, metadata: { unstable_state: null, unstable_annotations: [], unstable_data: [], steps: [], custom: {} } }
    : { id: `m${index}`, role: "user", createdAt, content: [{ type: "text", text: `Question ${index}` }], attachments: [],
      metadata: { custom: {} } });
}

function LastText() {
  const part = useAuiState((state) => state.thread.messages.at(-1)?.content[0]);
  return createElement("output", null, part?.type === "text" ? part.text : "");
}

function Transcript({ messages }: { messages: ThreadMessage[] }) {
  const runtime = useExternalStoreRuntime({ messages, isRunning: true, convertMessage: (message) => message, onNew: async () => {} });
  return createElement(AssistantRuntimeProvider, { runtime }, createElement(ContextTimeline, { threadId: undefined }), createElement(LastText));
}

test("a streamed token redraws only the message it lands in, not every row of the transcript", async () => {
  const queries = new QueryClient();
  const earlier = history(20);
  const reply = (text: string): ThreadMessage => ({ ...earlier[1]!, id: "live", content: [{ type: "text", text }], status: { type: "running" } } as ThreadMessage);
  const view = (messages: ThreadMessage[]) => createElement(QueryClientProvider, { client: queries },
    createElement(MemoryRouter, null, createElement(Transcript, { messages })));
  mounted = await mount(view([...earlier, reply("Hel")]));
  expect(rendered.get("m0")).toBeGreaterThan(0);
  const before = new Map(rendered);

  for (const text of ["Hell", "Hello", "Hello,", "Hello, world"]) await mounted.rerender(view([...earlier, reply(text)]));
  await settled(() => {});

  const redrawn = earlier.filter(({ id }) => rendered.get(id) !== before.get(id)).map(({ id }) => id);
  expect(mounted.container.querySelector("output")?.textContent).toBe("Hello, world");
  expect(redrawn).toEqual([]);
});

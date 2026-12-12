import { createElement, type ReactNode } from "react";
import { QueryClient, QueryClientProvider } from "@tanstack/react-query";
import { queryKeys } from "@ownbot/client-core";
import type { ThreadHistoryResponse } from "@ownbot/contracts";
import { afterEach, expect, test, vi } from "vitest";
import { mount, type Mounted } from "../bots/connectors/test-dom";
import Chat from "./chat";
import type { Bot } from "../../lib/bots/types";
import { clearLiveSteered, noteSteeredFrame } from "../../lib/chat/live-steered";

const { passthrough } = vi.hoisted(() => ({ passthrough: ({ children }: { children?: ReactNode }) => children ?? null }));
const threadId = "thread";
vi.mock("@assistant-ui/react", () => ({
  AuiIf: () => null,
  ThreadPrimitive: { Root: passthrough, Viewport: ({ children, className }: { children: ReactNode; className: string }) =>
    createElement("div", { "data-viewport": "", className }, children) },
  useAuiState: (select: (state: { threadListItem: { remoteId: string }; thread: { messages: unknown[] } }) => unknown) =>
    select({ threadListItem: { remoteId: threadId }, thread: { messages: [] } }),
}));
vi.mock("../reactions/thread-reactions", () => ({ ThreadReactionsProvider: passthrough }));
vi.mock("./tool-card", () => ({ TurnStepsProvider: passthrough }));
vi.mock("./chat-skeleton", () => ({ default: () => null }));
vi.mock("./composer", () => ({ default: () => createElement("textarea", { "aria-label": "Message" }) }));
vi.mock("./empty-chat", () => ({ default: () => null }));
vi.mock("./context-dividers", () => ({ default: () => null }));
vi.mock("./run-error-notice", () => ({ default: () => null }));
vi.mock("./thread-activity", () => ({ default: () => null }));
vi.mock("./skill-question-card", () => ({ default: () => null }));
vi.mock("../approvals/waiting", () => ({
  default: ({ liveThreadId }: { liveThreadId?: string }) => createElement("section", { "aria-label": "Needs you" }, liveThreadId),
}));

let mounted: Mounted | undefined;
const runId = "run";
afterEach(() => {
  mounted?.unmount();
  mounted = undefined;
  clearLiveSteered(threadId, runId);
});

const bot = (runtime: Bot["runtime"]) => ({ id: "bot", name: "Ledger", runtime } as Bot);
const needsYou = (container: HTMLElement) => container.querySelector('[aria-label="Needs you"]')?.textContent ?? null;
const remoteRuntime = { kind: "agui_remote", endpointUrl: "https://agent.example/" } as const;

function mountChat(runtime: Bot["runtime"], history: ThreadHistoryResponse = { messages: [], headId: null }, overlay?: ReactNode) {
  const client = new QueryClient();
  client.setQueryData(queryKeys.threadMessages(threadId), history);
  return mount(createElement(QueryClientProvider, { client },
    createElement(Chat, { bot: bot(runtime), motion: "idle", threadId, overlay })));
}

test("the transcript bounds the overlay above the composer", async () => {
  mounted = await mountChat(remoteRuntime, undefined, createElement("section", { "aria-label": "Provider updates" }));
  const { container } = mounted;
  const overlay = container.querySelector('[aria-label="Provider updates"]');
  const viewport = container.querySelector("[data-viewport]");
  const composer = container.querySelector('[aria-label="Message"]');
  expect(viewport?.parentElement?.classList.contains("relative")).toBe(true);
  expect(overlay?.parentElement).toBe(viewport?.parentElement);
  expect(viewport?.parentElement?.contains(composer)).toBe(false);
});

test.each([
  ["a remote agent", remoteRuntime],
  ["a provider CLI", { kind: "cli", provider: "claude" }],
] as const)("the open thread's live questions are shown for %s", async (_label, runtime) => {
  mounted = await mountChat(runtime);
  expect(needsYou(mounted.container)).toBe(threadId);
});

test("shows the mailbox, awaiting replies and live steered messages for a remote agent", async () => {
  noteSteeredFrame(threadId, runId, {
    type: "CUSTOM",
    name: "ownbot.steered",
    value: { messageId: crypto.randomUUID(), text: "Use the updated ledger" },
  });
  mounted = await mountChat(remoteRuntime, {
    messages: [],
    headId: null,
    routineEvents: [{ seq: 1, createdAt: "2026-11-26T09:00:00.000Z", type: "routine.created", routineId: crypto.randomUUID(), name: "Morning" }],
    mailbox: [{
      deliveryId: crypto.randomUUID(),
      senderBotId: crypto.randomUUID(),
      senderName: "Ledger",
      recipientBotId: crypto.randomUUID(),
      recipientName: "Reviewer",
      direction: "outbound",
      status: "queued",
      progress: "asked",
      expectsReply: true,
      text: "Check the totals",
      createdAt: "2026-11-26T10:00:00.000Z",
      discardReason: null,
    }],
  });

  const { container } = mounted;
  expect(container.textContent).not.toContain("Routine activity");
  expect.soft(container.querySelector("summary")?.textContent).toBe("Bot messages (1)");
  expect.soft(container.querySelector('[aria-label="Awaiting replies"] [data-awaiting="asked"]')?.textContent ?? "").toContain("Check the totals");
  expect.soft(container.querySelector("[data-live-steered]")?.textContent).toBe("Use the updated ledger");
});

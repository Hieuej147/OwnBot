import { createContext, createElement, useContext, type ReactNode } from "react";
import { QueryClient, QueryClientProvider } from "@tanstack/react-query";
import { queryKeys } from "@ownbot/client-core";
import type { BotMailboxEntry, SkillQuestion, ThreadHistoryResponse } from "@ownbot/contracts";
import { MemoryRouter } from "react-router-dom";
import { afterEach, expect, test, vi } from "vitest";
import { mount, type Mounted } from "../bots/connectors/test-dom";
import Chat from "./chat";
import type { Bot } from "../../lib/bots/types";
import { clearLiveSteered, noteSteeredFrame } from "../../lib/chat/live-steered";
import { RunErrorProvider, createRunErrorStore } from "../../lib/chat/run-errors";

const { passthrough } = vi.hoisted(() => ({ passthrough: ({ children }: { children?: ReactNode }) => children ?? null }));
const threadId = "thread";
const MessageId = createContext("");
let shown: { id: string; createdAt: Date }[] = [];
vi.mock("@assistant-ui/react", () => ({
  AuiIf: () => null,
  ThreadPrimitive: {
    Root: passthrough,
    Viewport: ({ children, className }: { children: ReactNode; className: string }) =>
      createElement("div", { "data-viewport": "", className }, children),
    Messages: ({ children }: { children: () => ReactNode }) =>
      shown.map(({ id }) => createElement(MessageId.Provider, { key: id, value: id }, children())),
  },
  useAuiState: (select: (state: { threadListItem: { remoteId: string }; thread: { messages: typeof shown }; message: { id: string } }) => unknown) =>
    select({ threadListItem: { remoteId: threadId }, thread: { messages: shown }, message: { id: useContext(MessageId) } }),
}));
vi.mock("../reactions/thread-reactions", () => ({ ThreadReactionsProvider: passthrough }));
vi.mock("./tool-card", () => ({ TranscriptPartsProvider: passthrough }));
vi.mock("./chat-skeleton", () => ({ default: () => null }));
vi.mock("./composer", () => ({ default: () => createElement("textarea", { "aria-label": "Message" }) }));
vi.mock("./empty-chat", () => ({ default: () => null }));
vi.mock("./message", () => ({ default: () => createElement("p", null, useContext(MessageId)) }));
vi.mock("./turn-anchor", () => ({ TurnAnchor: () => null }));
vi.mock("./run-error-notice", () => ({ default: () => null }));
vi.mock("./thread-activity", () => ({ default: () => null }));
vi.mock("../approvals/waiting", () => ({
  default: ({ liveThreadId }: { liveThreadId?: string }) => createElement("section", { "aria-label": "Needs you" }, liveThreadId),
}));

let mounted: Mounted | undefined;
const runId = "run";
afterEach(() => {
  mounted?.unmount();
  mounted = undefined;
  shown = [];
  clearLiveSteered(threadId, runId);
});

const bot = (runtime: Bot["runtime"]) => ({ id: "bot", name: "Ledger", runtime } as Bot);
const needsYou = (container: HTMLElement) => container.querySelector('[aria-label="Needs you"]')?.textContent ?? null;
const remoteRuntime = { kind: "agui_remote", endpointUrl: "https://agent.example/" } as const;

async function mountChat(runtime: Bot["runtime"], history: ThreadHistoryResponse = { messages: [], headId: null }) {
  const client = new QueryClient();
  client.setQueryData(queryKeys.threadMessages(threadId), history);
  shown = history.messages.map(({ id, createdAt }) => ({ id, createdAt: new Date(createdAt) }));
  const runErrors = createRunErrorStore();
  const render = () => createElement(QueryClientProvider, { client }, createElement(RunErrorProvider, { store: runErrors,
    children: createElement(MemoryRouter, {}, createElement(Chat, { bot: bot(runtime), motion: "idle", threadId })) }));
  const chat = await mount(render());
  return { ...chat, showMessage: (message: typeof shown[number]) => {
    shown = [...shown, message];
    return chat.rerender(render());
  } };
}

test.each([
  ["a remote agent", remoteRuntime],
  ["a provider CLI", { kind: "cli", provider: "claude" }],
] as const)("the open thread's live questions are shown for %s", async (_label, runtime) => {
  mounted = await mountChat(runtime);
  expect(needsYou(mounted.container)).toBe(threadId);
});

test("keeps skill cards and mailbox groups between messages while showing live activity", async () => {
  noteSteeredFrame(threadId, runId, {
    type: "CUSTOM",
    name: "ownbot.steered",
    value: { messageId: crypto.randomUUID(), text: "Use the updated ledger" },
  });
  const at = (minute: number) => new Date(Date.UTC(2026, 10, 26, 10, minute)).toISOString();
  const question: SkillQuestion = {
    id: crypto.randomUUID(), kind: "create", status: "saved", createdAt: at(10),
    draft: {
      name: "weekly-report", description: "Prepare the weekly report", whenToUse: "On reporting day",
      steps: ["Verify dates"], checks: [], askFirst: [],
      source: { threadId: crypto.randomUUID(), turnIds: [crypto.randomUUID()] },
    },
  };
  const delivery: BotMailboxEntry = {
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
    createdAt: at(10),
    discardReason: null,
  };
  const earlier = { ...delivery, deliveryId: crypto.randomUUID(), createdAt: at(0), expectsReply: false };
  const grouped = { ...delivery, deliveryId: crypto.randomUUID(), createdAt: at(12), expectsReply: false };
  const chat = await mountChat(remoteRuntime, {
    messages: [
      { id: "First exchange", parentId: null, role: "assistant", content: "First exchange", reactions: [], createdAt: at(5) },
    ],
    headId: "First exchange",
    activeRun: { runId, startSeq: 1 },
    skillLearning: { canSave: true, questions: [question, { ...question, id: crypto.randomUUID(), kind: "update" }] },
    mailbox: [earlier, delivery, grouped],
    readTarget: { kind: "delivery", id: delivery.deliveryId },
    readPosition: { seq: 1, manualUnreadSeq: 0, unread: true },
  });
  mounted = chat;

  const { container } = mounted;
  const viewport = container.querySelector("[data-viewport]")!;
  const timeline = () => [...viewport.querySelectorAll("summary, [data-chat-message-id] > p")].map((node) => node.textContent);
  const firstExchange = ["Bot messages (1)", "First exchange", "Skill created weekly-report", "Skill updated weekly-report", "Bot messages (2)"];
  expect(timeline()).toEqual(firstExchange);
  await chat.showMessage({ id: "Next message", createdAt: new Date(at(15)) });
  expect(timeline()).toEqual([...firstExchange, "Next message"]);
  const target = viewport.querySelector(`[data-chat-delivery-id="${delivery.deliveryId}"]`);
  expect(target?.closest("details")?.open).toBe(true);
  expect(viewport.querySelector<HTMLDetailsElement>("details")?.open).toBe(false);
  expect.soft(container.querySelector('[aria-label="Awaiting replies"] [data-awaiting="asked"]')?.textContent ?? "").toContain("Check the totals");
  expect.soft(container.querySelector("[data-live-steered]")?.textContent).toBe("Use the updated ledger");
});

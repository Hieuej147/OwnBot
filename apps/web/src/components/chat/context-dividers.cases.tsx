import { afterEach, expect, test, vi } from "vitest";
import { MemoryRouter } from "react-router-dom";
import { AssistantRuntimeProvider, useAuiState, useExternalStoreRuntime } from "@assistant-ui/react";
import { QueryClient, QueryClientProvider } from "@tanstack/react-query";
import { rowToThreadMessage } from "@ownbot/client-core";
import type { ThreadHistoryResponse } from "@ownbot/contracts";
import { button, click, mount, type Mounted } from "../bots/connectors/test-dom";
import ContextTimeline from "./context-dividers";

const { at, history, currentHistory, earlier } = vi.hoisted(() => {
  const at = "2026-11-11T00:00:00.000Z";
  const history = { messages: [], headId: null, reset: { resetSeq: 7, clearedAt: at } };
  return {
    at,
    history,
    currentHistory: vi.fn<() => ThreadHistoryResponse>(() => history),
    earlier: vi.fn(),
  };
});

vi.mock("../../lib/threads/queries", async (importOriginal) => ({
  ...await importOriginal<typeof import("../../lib/threads/queries")>(),
  useChatHistory: () => ({ data: currentHistory() }),
  useEarlierChatHistory: earlier,
}));
vi.mock("./message", () => ({ default: () => {
  const id = useAuiState((state) => state.message.id);
  return <p>{id}</p>;
} }));
vi.mock("./tool-card", () => ({ TranscriptPartsProvider: ({ children }: { children: React.ReactNode }) => children }));

const message = { id: "Earlier message", role: "user" as const, content: "Earlier message", parentId: null, createdAt: at, reactions: [] };
const current = rowToThreadMessage({ id: "Current message", role: "user", content: "Current message", createdAt: new Date(at) });
const client = new QueryClient();
function Timeline({ link = "/c/thread", messages = [current] }: { link?: string; messages?: readonly (typeof current)[] }) {
  const runtime = useExternalStoreRuntime({ messages, convertMessage: (item) => item, onNew: async () => {} });
  return <QueryClientProvider client={client}><MemoryRouter initialEntries={[link]}>
    <AssistantRuntimeProvider runtime={runtime}><ContextTimeline threadId="thread" /></AssistantRuntimeProvider>
  </MemoryRouter></QueryClientProvider>;
}

let mounted: Mounted | undefined;
afterEach(() => { mounted?.unmount(); currentHistory.mockReturnValue(history); earlier.mockReset(); client.clear(); });

test("shows one dated reset divider and reveals earlier messages above it on demand", async () => {
  const first = { ...message, createdAt: "2026-11-10T00:00:00.000Z" };
  const last = { ...message, id: "Last earlier message", parentId: first.id };
  const createdAt = "2026-11-10T12:00:00.000Z";
  const deliveryId = crypto.randomUUID();
  const earlierHistory: ThreadHistoryResponse = {
    ...history, messages: [first, last], headId: last.id,
    mailbox: [{
      deliveryId, createdAt, senderBotId: crypto.randomUUID(), senderName: "Ledger",
      recipientBotId: crypto.randomUUID(), recipientName: "Reviewer", direction: "outbound",
      status: "queued", progress: "asked", expectsReply: false, text: "Check the totals", discardReason: null,
    }],
    skillLearning: { canSave: true, questions: [{
      id: crypto.randomUUID(), kind: "create", status: "saved", createdAt,
      draft: {
        name: "weekly-report", description: "Prepare the weekly report", whenToUse: "On reporting day",
        steps: ["Verify dates"], checks: [], askFirst: [],
        source: { threadId: crypto.randomUUID(), turnIds: [crypto.randomUUID()] },
      },
    }] },
  };
  earlier.mockImplementation((_thread, _reset, _target, enabled) => ({ data: enabled ? earlierHistory : undefined }));
  mounted = await mount(<Timeline />);
  const divider = mounted.container.querySelector('[aria-label="Context cleared"]');
  expect(divider?.querySelector("time")?.dateTime).toBe(at);
  expect(mounted.container.textContent).not.toContain("Earlier message");
  expect(earlier).toHaveBeenLastCalledWith("thread", 7, undefined, false);
  await click(button(mounted.container, "Show earlier messages"));
  expect(earlier).toHaveBeenLastCalledWith("thread", 7, undefined, true);
  expect(mounted.container.textContent).toMatch(/Earlier message.*Skill created.*Bot messages \(1\).*Last earlier message.*Context cleared.*Current message/);
  expect(mounted.container.querySelector(`[data-chat-delivery-id="${deliveryId}"]`)
    ?.closest("[data-chat-message-id]")?.getAttribute("data-chat-message-id")).toBe(first.id);
  await click(button(mounted.container, "Hide earlier messages"));
  expect(earlier).toHaveBeenLastCalledWith("thread", 7, undefined, false);
  expect(mounted.container.textContent).not.toContain("Earlier message");
});

test("opens earlier history for a message link and lets the reader hide it again", async () => {
  earlier.mockReturnValue({ data: { ...history, messages: [message], headId: message.id } });
  mounted = await mount(<Timeline link="/c/thread?message=Earlier%20message" />);
  expect(earlier).toHaveBeenLastCalledWith("thread", 7, message.id, true);
  expect(mounted.container.textContent).toMatch(/Earlier message.*Context cleared.*Current message/);
  await click(button(mounted.container, "Hide earlier messages"));
  expect(mounted.container.textContent).not.toContain("Earlier message");
});

test("a later clear closes an earlier-message view opened by a link", async () => {
  earlier.mockReturnValue({ data: { ...history, messages: [message], headId: message.id } });
  const link = "/c/thread?message=Earlier%20message";
  mounted = await mount(<Timeline link={link} />);
  expect(mounted.container.textContent).toContain("Earlier message");
  const previous = history.reset;
  const clearedAt = "2026-11-12T00:00:00.000Z";
  try {
    history.reset = { resetSeq: 12, clearedAt };
    await mounted.rerender(<Timeline link={link} />);
    expect(mounted.container.textContent).not.toContain("Earlier message");
    expect([...mounted.container.querySelectorAll('[aria-label="Context cleared"] time')].map((element) => element.getAttribute("datetime"))).toEqual([clearedAt]);
  } finally {
    history.reset = previous;
  }
});

const routineId = "22222222-2222-4222-8222-222222222222";
const otherRoutineId = "33333333-3333-4333-8333-333333333333";
const onMinute = (minute: number) => `2026-11-10T12:${String(minute).padStart(2, "0")}:00.000Z`;

test("places routine markers before, between and after messages in timestamp order", async () => {
  const first = rowToThreadMessage({ id: "First message", role: "user", content: "First", createdAt: new Date(onMinute(15)) });
  const second = rowToThreadMessage({ id: "Second message", role: "assistant", content: "Second", createdAt: new Date(onMinute(30)) });
  currentHistory.mockReturnValue({
    messages: [{ ...message, id: first.id, createdAt: onMinute(10) }], headId: first.id,
    routineEvents: [
      { seq: 5, createdAt: onMinute(21), type: "routine.fired", routineId },
      { seq: 1, createdAt: onMinute(0), type: "routine.created", routineId, name: "Morning" },
      { seq: 4, createdAt: onMinute(20), type: "routine.updated", routineId, name: "Morning brief", enabled: false },
      { seq: 2, createdAt: onMinute(10), type: "routine.fired", routineId },
      { seq: 6, createdAt: onMinute(22), type: "routine.fired", routineId: otherRoutineId },
      { seq: 7, createdAt: onMinute(40), type: "routine.fired", routineId: otherRoutineId },
    ],
  });
  mounted = await mount(<Timeline messages={[first, second]} />);
  const { container } = mounted;
  expect([...container.querySelectorAll("p, time")].map((node) => node.getAttribute("datetime") ?? node.textContent)).toEqual([
    onMinute(0), "First message", onMinute(10), onMinute(20), onMinute(21), onMinute(22), "Second message", onMinute(40),
  ]);
  expect([...container.querySelectorAll("span")].map((node) => node.textContent)).toEqual([
    'Routine "Morning" was created', 'Routine "Morning" ran', 'Routine "Morning brief" was changed and is paused',
    'Routine "Morning brief" ran', "A routine ran", "A routine ran",
  ]);
  expect(container.querySelector("button, details")).toBeNull();
  expect(container.textContent).not.toContain("Routine activity");
});

test("groups consecutive runs and remembers the disclosure across earlier-history remounts", async () => {
  const earlierMessage = { ...message, createdAt: onMinute(0) };
  const nextMessage = { ...message, id: "Next earlier message", parentId: message.id, createdAt: onMinute(20) };
  earlier.mockImplementation((_thread, _reset, _target, enabled) => ({ data: enabled ? {
    ...history, messages: [earlierMessage, nextMessage], headId: nextMessage.id,
    routineEvents: [
      { seq: 1, createdAt: onMinute(1), type: "routine.created", routineId, name: "Morning" },
      ...[2, 3, 4].map((seq) => ({ seq, createdAt: onMinute(seq), type: "routine.fired", routineId })),
    ],
  } : undefined }));
  mounted = await mount(<Timeline />);
  const { container } = mounted;
  await click(button(container, "Show earlier messages"));
  const group = () => button(container, "Morning ran 3 times");
  const panel = () => container.querySelector<HTMLElement>(`[id="${group().getAttribute("aria-controls")}"]`);
  expect(container.textContent).toMatch(/Earlier message.*Morning ran 3 times.*Next earlier message.*Context cleared/);
  expect(container.querySelectorAll("button[aria-controls]")).toHaveLength(1);
  expect(group().getAttribute("aria-expanded")).toBe("false");
  expect(panel()?.hidden).toBe(true);
  await click(group());
  expect(group().getAttribute("aria-expanded")).toBe("true");
  expect(panel()?.hidden).toBe(false);
  expect([...panel()!.querySelectorAll("time")].map((time) => time.dateTime)).toEqual([2, 3, 4].map(onMinute));
  await click(button(container, "Hide earlier messages"));
  await click(button(container, "Show earlier messages"));
  expect(group().getAttribute("aria-expanded")).toBe("true");
  await click(group());
  await click(button(container, "Hide earlier messages"));
  await click(button(container, "Show earlier messages"));
  expect(group().getAttribute("aria-expanded")).toBe("false");
  expect(container.querySelector("details")).toBeNull();
});

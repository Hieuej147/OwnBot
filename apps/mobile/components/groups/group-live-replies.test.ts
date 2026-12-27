import { EventType, type BaseEvent } from "@ag-ui/client";
import { createGroupLiveReplies, liveDraft, RUN_DONE_MS, type LiveDraft } from "@ownbot/client-core";
import { Children, type ReactElement, type ReactNode } from "react";
import { afterEach, expect, test, vi } from "vitest";
import { RunElapsed } from "../chat/run-status-line";
import { LiveReply } from "./group-live-replies";

vi.mock("react", async (load) => ({
  ...await load<typeof import("react")>(),
  useMemo: (factory: () => unknown) => factory(),
  useSyncExternalStore: (_subscribe: unknown, snapshot: () => unknown) => snapshot(),
}));
vi.mock("react-native", () => ({ Text: "Text", View: "View" }));
vi.mock("../shared/bot-avatar", () => ({ BotAvatar: "BotAvatar" }));
vi.mock("../chat/tool-line", () => ({ ShimmerText: "ShimmerText" }));
vi.mock("../chat/plan-card", () => ({ PlanCard: "PlanCard" }));
vi.mock("../content/markdown", () => ({ BotMarkdown: "BotMarkdown" }));
vi.mock("../content/primitives", () => ({ copyText: vi.fn() }));

const target = { id: "task", recipientBotId: "writer", executionThreadId: "thread", runId: "run" };
const bot = { id: "writer", name: "Writer", color: "#2563eb", avatar: null };
const frame = (event: object) => liveDraft([event as BaseEvent]);
const children = (row: ReactElement<{ children?: ReactNode }>) => Children.toArray(row.props.children) as ReactElement<{ children?: ReactNode }>[];
const parts = (row: ReactElement<{ children?: ReactNode }>) => {
  const [avatar, content] = children(row);
  const [header] = children(content!);
  const [, label, elapsed] = children(header!);
  return { avatar, label, elapsed };
};

afterEach(() => vi.useRealTimers());

test.each([false, true])("renders a shared label and hidden elapsed time with reduced motion %s", (reduced) => {
  vi.useFakeTimers({ now: 0 });
  const draft = frame({ type: EventType.TOOL_CALL_START, toolCallId: "call", toolCallName: "browser_navigate" });
  const { avatar, label, elapsed } = parts(LiveReply({ reply: { target, draft, startedAt: 0 }, bot, name: bot.name, reduced })!);
  expect(avatar).toMatchObject({ props: { motion: reduced ? undefined : "working" } });
  expect(label?.props.children).toBe("Using the browser");
  expect(elapsed?.type).toBe(RunElapsed);
  vi.advanceTimersByTime(2000);
  expect(RunElapsed((elapsed as ReactElement<Parameters<typeof RunElapsed>[0]>).props)).toMatchObject({ props: {
    "aria-hidden": true, accessibilityElementsHidden: true, importantForAccessibility: "no-hide-descendants", children: ["· ", "2s"],
  } });
});

test("keeps Done for one motion when the open task disappears before the terminal frame", () => {
  vi.useFakeTimers({ now: 0 });
  let receive!: (draft: LiveDraft) => void;
  const store = createGroupLiveReplies((_target, _signal, publish) => { receive = publish; });
  const row = () => {
    const reply = store.getSnapshot()[0];
    return reply ? LiveReply({ reply, bot, name: bot.name, reduced: false }) : null;
  };
  store.update([target]);
  receive(frame({ type: EventType.TOOL_CALL_START, toolCallId: "call", toolCallName: "channel_transfer" }));
  expect(parts(row()!).avatar).toMatchObject({ props: { motion: "handoff" } });
  store.update([]);
  expect(row()).toBeNull();
  const done = frame({ type: EventType.RUN_FINISHED, threadId: "thread", runId: "run" });
  receive(done);
  expect(parts(row()!)).toMatchObject({ avatar: { props: { motion: "done", duration: RUN_DONE_MS } }, label: { props: { children: "Done" } }, elapsed: undefined });
  vi.advanceTimersByTime(RUN_DONE_MS - 1);
  receive(done);
  expect(row()).not.toBeNull();
  vi.advanceTimersByTime(1);
  expect(row()).toBeNull();
  store.reset();
});

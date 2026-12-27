import { Children, type ReactElement } from "react";
import { createRunElapsed, createRunStatusClock, runStatus } from "@ownbot/client-core";
import { afterEach, expect, test, vi } from "vitest";
import { Thinking } from "./run-status-line";

vi.mock("react-native", () => ({ Text: "Text", View: "View" }));
vi.mock("../shared/bot-avatar", () => ({ BotAvatar: "BotAvatar" }));
vi.mock("./tool-line", () => ({ ShimmerText: "ShimmerText" }));

afterEach(() => vi.useRealTimers());

const bot = { name: "My bot", avatar: null };
const idle = { hasParts: false, waiting: false };
const parts = (status: NonNullable<ReturnType<typeof runStatus>>, startedAt: number, reduceMotion = false) =>
  Children.toArray(Thinking({ bot, status, startedAt, reduceMotion }).props.children) as ReactElement[];

test("returns after a streaming gap with the original run timer and the working avatar", () => {
  vi.useFakeTimers({ now: 0 });
  const clock = createRunStatusClock();
  clock.update(true, "thread", "");
  const startedAt = clock.getSnapshot().startedAt!;
  expect(parts(runStatus(idle)!, startedAt)[0]?.props).toMatchObject({ motion: "thinking" });

  vi.advanceTimersByTime(1000);
  clock.update(true, "thread", "First");
  vi.advanceTimersByTime(1000);
  clock.update(true, "thread", "First sentence.");
  const status = () => runStatus({ ...idle, hasParts: true }, { streaming: clock.getSnapshot().streaming });
  vi.advanceTimersByTime(1499);
  expect(status()).toBeUndefined();
  vi.advanceTimersByTime(1);
  expect(parts(status()!, startedAt, true)).toMatchObject([
    { props: { motion: undefined } },
    { props: { role: "status", accessibilityLiveRegion: "polite", children: { props: { children: "Working" } } } },
    { props: { startedAt: 0, withLabel: true } },
  ]);
  expect(createRunElapsed(startedAt).getSnapshot()).toBe("3s");
  clock.update(false, "thread", "First sentence.");
  expect(clock.getSnapshot().startedAt).toBeUndefined();
});

test("keeps only the avatar and timer when the active tool label is in view", () => {
  const active = { toolName: "ui_show", argsText: "{}" };
  const activity = { ...idle, hasParts: true, active };
  expect(parts(runStatus(activity)!, 0)[1]?.props).toMatchObject({
    children: { props: { children: "Preparing a visual" } },
  });
  expect(parts(runStatus(activity, { toolInView: true })!, 0)).toMatchObject([
    { props: { motion: "working" } },
    { props: { withLabel: false } },
  ]);
});

test("announces waiting without increasing the live text as elapsed time changes", () => {
  const [avatar, label, timer] = parts(runStatus({ ...idle, waiting: true })!, 0);
  expect(avatar?.props).toMatchObject({ motion: "waiting" });
  expect(label?.props).toMatchObject({ children: { props: { children: "Waiting for you" } } });
  expect(timer?.props).toMatchObject({ startedAt: 0, withLabel: true });
});

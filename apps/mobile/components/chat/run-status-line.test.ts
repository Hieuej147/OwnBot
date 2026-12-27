import { Children, type ReactElement } from "react";
import { clearRunCompletion, getRunCompletion, createRunElapsed, createRunStatusClock, noteRunCompletionFrame, releaseRunCompletion, RUN_DONE_MS, runStatus } from "@ownbot/client-core";
import { afterEach, expect, test, vi } from "vitest";
import { RunErrorNotice, Thinking } from "./run-status-line";

vi.mock("react-native", () => ({ Text: "Text", View: "View" }));
vi.mock("../shared/bot-avatar", () => ({ BotAvatar: "BotAvatar" }));
vi.mock("./tool-line", () => ({ ShimmerText: "ShimmerText" }));

afterEach(() => { clearRunCompletion("thread"); vi.useRealTimers(); });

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

test("renders Done for one play without an elapsed timer, then hides the line", () => {
  vi.useFakeTimers();
  const line = () => getRunCompletion("thread")?.playing
    ? Thinking({ bot, status: runStatus(idle, { outcome: "completed" })!, startedAt: 0, reduceMotion: false })
    : null;
  noteRunCompletionFrame("thread", "run", { type: "RUN_FINISHED" });
  releaseRunCompletion("thread", "run");
  const children = Children.toArray(line()?.props.children);
  expect(children).toMatchObject([
    { props: { motion: "done", duration: RUN_DONE_MS } },
    { props: { role: "status", children: { props: { children: "Done" } } } },
  ]);
  vi.advanceTimersByTime(RUN_DONE_MS - 1);
  noteRunCompletionFrame("thread", "run", { type: "RUN_FINISHED" });
  expect(line()?.props.testID).toBe("chat-run-done");
  vi.advanceTimersByTime(1);
  expect(line()).toBeNull();
});

test.each([false, true])("shows the bot beside the error and respects reduced motion (%s)", (reduceMotion) => {
  const notice = RunErrorNotice({ bot, message: "Sample run error.", reduceMotion });
  expect(Children.toArray(notice.props.children)).toMatchObject([
    { props: { motion: reduceMotion ? undefined : "failed" } },
    { props: { accessibilityRole: "alert", children: "Sample run error." } },
  ]);
});

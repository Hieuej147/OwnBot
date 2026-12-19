import type { ScreenSession } from "@ownbot/contracts";
import { expect, test, vi } from "vitest";
import { createScreenSession, screenCapability, screenSource } from "./screen-session";

const session = (mode: "view" | "control", url = `https://host.example/screen/${mode}-1/embed.html`): ScreenSession =>
  ({ mode, url, expiresAt: new Date(120_000).toISOString() });

function setup() {
  const timers: { run: () => void; ms: number; cancelled: boolean }[] = [];
  const open = vi.fn(async (action: string) => session(action === "control" ? "control" : "view"));
  const viewIfAttached = vi.fn<() => Promise<ScreenSession | null>>(async () => session("view"));
  const renew = vi.fn(async (current: ScreenSession) => current);
  const screen = createScreenSession({ open, viewIfAttached, renew, now: () => 0, later(run, ms) {
    const timer = { run, ms, cancelled: false };
    timers.push(timer);
    return () => { timer.cancelled = true; };
  } });
  return { screen, open, viewIfAttached, renew, due: () => timers.filter((timer) => !timer.cancelled) };
}

test("opens only a screen on the host the person signed in to", () => {
  expect(screenSource(session("view"), "https://host.example")).toBe("https://host.example/screen/view-1/embed.html");
  expect(screenSource(session("view"), "https://other.example")).toBeUndefined();
  for (const url of ["https://host.example/screen/a/other.html", "https://user@host.example/screen/a/embed.html", "https://host.example/screen/a/embed.html#x"]) {
    expect(screenSource(session("view", url), "https://host.example")).toBeUndefined();
  }
  expect(screenCapability(session("control"))).toBe("control-1");
});

test("renews the screen before it expires, once", async () => {
  const { screen, renew, due } = setup();
  await screen.act("control");
  expect(due().map(({ ms }) => ms)).toEqual([105_000]);
  let unsubscribe!: () => void;
  const refreshed = new Promise<void>((resolve) => {
    unsubscribe = screen.subscribe(() => { if (!screen.snapshot().busy) resolve(); });
  });
  due()[0]!.run();
  await refreshed;
  unsubscribe();
  expect(renew).toHaveBeenCalledOnce();
  expect(due()).toHaveLength(1);
});

test("falls back to watching when control is lost", async () => {
  const { screen, renew, open, viewIfAttached } = setup();
  await screen.act("control");
  renew.mockRejectedValueOnce(new Error("gone"));
  await screen.refresh();
  expect(viewIfAttached).toHaveBeenCalledOnce();
  expect(open).toHaveBeenCalledExactlyOnceWith("control", undefined);
  expect(screen.snapshot()).toMatchObject({ busy: false, session: { mode: "view" }, error: expect.stringMatching(/^Control ended/) });
});

test("status refresh watches an attached desktop and a replacement can stay off", async () => {
  const previous = setup();
  await previous.screen.preview(false);
  expect(previous.screen.snapshot().session).toBeUndefined();
  expect(previous.open).not.toHaveBeenCalled();
  expect(previous.viewIfAttached).not.toHaveBeenCalled();
  await previous.screen.preview(true);
  expect(previous.viewIfAttached).toHaveBeenCalledOnce();
  expect(previous.screen.snapshot().session).toEqual(session("view"));
  previous.screen.close();
  expect(previous.due()).toHaveLength(0);

  const replacement = setup();
  await replacement.screen.preview(false);
  expect(replacement.screen.snapshot().session).toBeUndefined();
  expect(replacement.viewIfAttached).not.toHaveBeenCalled();
  expect(replacement.open).not.toHaveBeenCalled();
  await replacement.screen.act("view");
  expect(replacement.open).toHaveBeenCalledExactlyOnceWith("view", undefined);
});

test("refresh and retry return to the off state when the watched desktop disappears", async () => {
  const { screen, viewIfAttached, open, renew, due } = setup();
  await screen.preview(true);
  viewIfAttached.mockResolvedValue(null);
  await screen.refresh();
  expect(screen.snapshot()).toEqual({ desktopOff: true, busy: false });
  expect(due()).toHaveLength(0);
  await screen.refresh();
  expect(screen.snapshot()).toEqual({ desktopOff: true, busy: false });
  expect(viewIfAttached).toHaveBeenCalledTimes(3);
  expect(open).not.toHaveBeenCalled();
  expect(renew).not.toHaveBeenCalled();
});

test("a failed action keeps the open screen and says so", async () => {
  const { screen, open } = setup();
  await screen.act("view");
  open.mockRejectedValueOnce(new Error("busy"));
  expect(await screen.act("control")).toBe(false);
  expect(screen.snapshot()).toMatchObject({ session: { mode: "view" }, error: expect.any(String) });
});

test("a closed screen ignores late answers and stops renewing", async () => {
  const { screen, open, due } = setup();
  let answer!: (value: ScreenSession) => void;
  open.mockImplementationOnce(() => new Promise((resolve) => { answer = resolve; }));
  const opening = screen.act("view");
  screen.close();
  answer(session("view"));
  await opening;
  expect(screen.snapshot().session).toBeUndefined();
  expect(due()).toHaveLength(0);
});

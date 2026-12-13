import type { ScreenSession } from "@ownbot/contracts";
import { expect, test, vi } from "vitest";
import { createScreenSession, screenCapability, screenSource } from "./screen-session";

const session = (mode: "view" | "control", url = `https://host.example/screen/${mode}-1/embed.html`): ScreenSession =>
  ({ mode, url, expiresAt: new Date(120_000).toISOString() });

function setup() {
  const timers: { run: () => void; ms: number; cancelled: boolean }[] = [];
  const open = vi.fn(async (action: string) => session(action === "control" ? "control" : "view"));
  const renew = vi.fn(async (current: ScreenSession) => current);
  const screen = createScreenSession({ open, renew, now: () => 0, later(run, ms) {
    const timer = { run, ms, cancelled: false };
    timers.push(timer);
    return () => { timer.cancelled = true; };
  } });
  return { screen, open, renew, timers, due: () => timers.filter((timer) => !timer.cancelled) };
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
  due()[0]!.run();
  await vi.waitFor(() => expect(renew).toHaveBeenCalledOnce());
  await vi.waitFor(() => expect(due()).toHaveLength(1));
});

test("falls back to watching when control is lost", async () => {
  const { screen, renew } = setup();
  await screen.act("control");
  renew.mockRejectedValueOnce(new Error("gone"));
  await screen.refresh();
  expect(screen.snapshot()).toMatchObject({ busy: false, session: { mode: "view" }, error: expect.stringMatching(/^Control ended/) });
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

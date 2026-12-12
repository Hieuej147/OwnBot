import { expect, test, vi } from "vitest";
import { createDesktopShutdown } from "./desktop-shutdown.ts";

function browserExit() {
  let exit!: (clean: boolean) => void;
  const exited = new Promise<boolean>((resolve) => { exit = resolve; });
  return { exited, exit };
}

test("pipe loss before the CDP reply still waits for a successful process exit", async () => {
  const { exited, exit } = browserExit();
  const deadline = new AbortController();
  const command = vi.fn().mockRejectedValue(new Error("Pipe closed"));
  const shutdown = createDesktopShutdown(command, () => exited, () => deadline.signal);
  const result = shutdown.close();
  expect(shutdown.signal.aborted).toBe(true);
  expect(shutdown.close()).toBe(result);
  await Promise.resolve();
  expect(command).toHaveBeenCalledExactlyOnceWith(deadline.signal);
  exit(true);
  await expect(result).resolves.toBe(true);
});

test("the CDP acknowledgement alone cannot complete close before process exit", async () => {
  const { exited, exit } = browserExit();
  const deadline = new AbortController();
  const command = vi.fn().mockResolvedValue({});
  const shutdown = createDesktopShutdown(command, () => exited, () => deadline.signal);
  const result = shutdown.close();
  await Promise.resolve();
  expect(command).toHaveBeenCalledOnce();
  deadline.abort();
  await expect(result).resolves.toBe(false);
  exit(true);
  await expect(shutdown.close()).resolves.toBe(false);
});

test("an abnormal browser exit is a failed close", async () => {
  const shutdown = createDesktopShutdown(async () => ({}), async () => false, () => new AbortController().signal);
  await expect(shutdown.close()).resolves.toBe(false);
});

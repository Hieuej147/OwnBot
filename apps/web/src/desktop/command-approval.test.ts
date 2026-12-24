import { createElement } from "react";
import { afterEach, beforeEach, expect, test, vi } from "vitest";
import { button, click, mount, type Mounted } from "../components/bots/connectors/test-dom";
import { CommandApproval } from "./command-approval";

let mounted: Mounted | undefined;

beforeEach(() => {
  // The animated avatar asks for reduced motion.
  Object.defineProperty(window, "matchMedia", {
    configurable: true,
    value: () => ({ matches: true, addEventListener() {}, removeEventListener() {} }),
  });
});

afterEach(() => {
  mounted?.unmount();
  mounted = undefined;
  Reflect.deleteProperty(window, "__TAURI__");
});

function desktop(details: unknown) {
  const invoke = vi.fn(async (command: string) => command === "command_details" ? details : undefined);
  Object.defineProperty(window, "__TAURI__", { configurable: true, value: { core: { invoke }, event: {} } });
  return invoke;
}

const request = { botName: "Helper", screen: true, command: "", cwd: "", env: {}, remainingMs: 60_000 };

test("a screen request on several monitors sends the monitor the person picks", async () => {
  const invoke = desktop({
    ...request,
    monitors: [{ id: 41, name: "DP-1", width: 1920, height: 1080 }, { id: 42, name: "eDP-1", width: 1920, height: 1080 }],
    monitor: 42,
  });
  mounted = await mount(createElement(CommandApproval));
  const choices = [...mounted.container.querySelectorAll<HTMLInputElement>('input[type="radio"]')];
  expect(choices.map((choice) => choice.checked)).toEqual([false, true]);
  expect(mounted.container.textContent).toContain("Screen the bot may use");

  await click(choices[0]!);
  await click(button(mounted.container, "Allow"));
  expect(invoke).toHaveBeenLastCalledWith("command_decide", { allow: true, monitor: 41 });
});

test("denying a screen request sends no monitor", async () => {
  const invoke = desktop({
    ...request,
    monitors: [{ id: 41, name: "DP-1", width: 1920, height: 1080 }, { id: 42, name: "eDP-1", width: 1920, height: 1080 }],
    monitor: null,
  });
  mounted = await mount(createElement(CommandApproval));
  await click(button(mounted.container, "Deny"));
  expect(invoke).toHaveBeenLastCalledWith("command_decide", { allow: false, monitor: null });
});

test("a command request offers no monitors", async () => {
  const invoke = desktop({ ...request, screen: false, command: "ls", cwd: "/var/home/sample", monitors: [], monitor: null });
  mounted = await mount(createElement(CommandApproval));
  expect(mounted.container.querySelector('input[type="radio"]')).toBeNull();
  await click(button(mounted.container, "Run"));
  expect(invoke).toHaveBeenLastCalledWith("command_decide", { allow: true, monitor: null });
});

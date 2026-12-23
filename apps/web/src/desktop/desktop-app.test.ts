import { alerts, button, click, field, mount, settled, type, type Mounted } from "../components/bots/connectors/test-dom";
import { act, createElement } from "react";
import { afterEach, beforeEach, expect, test, vi } from "vitest";
import { DesktopApp } from "./desktop-app";
import type { DesktopBridge, DesktopDetails } from "./bridge";

let mounted: Mounted | undefined;
let reduced = true;
let hidden = false;

beforeEach(() => {
  reduced = true;
  hidden = false;
  Object.defineProperty(window, "matchMedia", {
    configurable: true,
    value: () => ({ matches: reduced, addEventListener() {}, removeEventListener() {} }),
  });
  Object.defineProperty(document, "hidden", { configurable: true, get: () => hidden });
});

afterEach(() => {
  mounted?.unmount();
  mounted = undefined;
  Reflect.deleteProperty(document, "hidden");
  Reflect.deleteProperty(window, "matchMedia");
  vi.useRealTimers();
  vi.unstubAllGlobals();
});

const origin = "https://ownbot.example.test";

function holdConnectionCheck() {
  let resolve!: (value: string) => void;
  let reject!: (reason: string) => void;
  const promise = new Promise<string>((accept, fail) => {
    resolve = accept;
    reject = fail;
  });
  return { promise, resolve, reject };
}

function fake(overrides: Partial<DesktopDetails> = {}) {
  let change = () => {};
  let details: DesktopDetails = {
    serverOrigin: null, phase: "signIn", sessionStatus: "Sign in to OwnBot in your browser.",
    about: false, visible: true, version: "0.1.0", update: null, updateChecks: true,
    updateStatus: "You have the latest desktop version.", ...overrides,
  };
  function update(fields: Partial<DesktopDetails>) {
    details = { ...details, ...fields };
    change();
  }
  const bridge = {
    details: vi.fn(async () => details),
    subscribe: vi.fn(async (listener: () => void) => {
      change = listener;
      return () => { change = () => {}; };
    }),
    checkServer: vi.fn(async (_address: string) => origin),
    saveServer: vi.fn(async (serverOrigin: string) => update({ serverOrigin, phase: "loading" })),
    openServer: vi.fn(async () => {}),
    startSignIn: vi.fn(async () => update({ phase: "waiting" })),
    cancelSignIn: vi.fn(async () => update({ phase: "signIn", sessionStatus: "Sign-in canceled." })),
    retryLoad: vi.fn(async (_automatic: boolean) => update({ phase: "loading" })),
    changeServer: vi.fn(async () => update({ serverOrigin: null, phase: "signIn" })),
    closeAbout: vi.fn(async () => update({ about: false })),
    openRelease: vi.fn(async () => {}),
    setUpdateChecks: vi.fn(async (updateChecks: boolean) => update({ updateChecks })),
  } satisfies DesktopBridge;
  return { bridge, update };
}

async function show(bridge: DesktopBridge) {
  mounted = await mount(createElement(DesktopApp, { bridge }));
  return mounted.container;
}

const avatar = (screen: HTMLElement) => screen.querySelector("[data-motion]")?.getAttribute("data-motion");
const title = (screen: HTMLElement) => screen.querySelector("h1")?.textContent;

test("choosing a server validates the address inline before calling the bridge", async () => {
  const { bridge } = fake();
  const screen = await show(bridge);
  expect(title(screen)).toBe("Choose server");
  const input = field<HTMLInputElement>(screen, "Server address");
  await type(input, "http://ownbot.example.test");
  await click(button(screen, "Check connection"));
  expect(alerts(screen).join()).toContain("Enter an HTTPS server address");
  expect(input.getAttribute("aria-invalid")).toBe("true");
  expect(button(screen, "Continue").disabled).toBe(true);
  expect(bridge.checkServer).not.toHaveBeenCalled();
  expect(avatar(screen)).toBe("failed");
});

test("a pending connection check uses Thinking and success enables Continue", async () => {
  const { bridge } = fake();
  const response = holdConnectionCheck();
  bridge.checkServer.mockReturnValueOnce(response.promise);
  const screen = await show(bridge);
  await type(field<HTMLInputElement>(screen, "Server address"), `${origin}/`);
  await click(button(screen, "Check connection"));
  expect(avatar(screen)).toBe("thinking");
  expect(button(screen, "Checking connection…").getAttribute("aria-busy")).toBe("true");
  expect(button(screen, "Continue").disabled).toBe(true);
  await settled(() => response.resolve(origin));
  expect(screen.textContent).toContain("OwnBot is reachable.");
  expect(button(screen, "Continue").disabled).toBe(false);
  await click(button(screen, "Continue"));
  expect(bridge.saveServer).toHaveBeenCalledWith(origin);
  expect(title(screen)).toBe("Opening OwnBot");
  expect(avatar(screen)).toBe("waiting");
});

test("an unsuccessful connection check shows an inline error and allows another check", async () => {
  const { bridge } = fake();
  const response = holdConnectionCheck();
  bridge.checkServer.mockReturnValueOnce(response.promise);
  const screen = await show(bridge);
  await type(field<HTMLInputElement>(screen, "Server address"), "http://localhost:5173");
  await click(button(screen, "Check connection"));
  expect(avatar(screen)).toBe("thinking");
  await settled(() => response.reject("OwnBot did not return a healthy response."));
  expect(avatar(screen)).toBe("failed");
  expect(alerts(screen).join()).toContain("OwnBot did not return a healthy response.");
  expect(button(screen, "Check connection").disabled).toBe(false);
});

test("browser sign-in waits for approval and shows Done before loading", async () => {
  const { bridge, update } = fake({ serverOrigin: origin });
  const screen = await show(bridge);
  await click(button(screen, "Sign in"));
  expect(bridge.startSignIn).toHaveBeenCalledOnce();
  expect(title(screen)).toBe("Finish signing in in your browser");
  expect(screen.textContent).toContain("5 minutes");
  expect(avatar(screen)).toBe("waiting");
  await settled(() => update({ phase: "paired", sessionStatus: "Your device is signed in." }));
  expect(title(screen)).toBe("Signed in");
  expect(avatar(screen)).toBe("done");
  await settled(() => update({ phase: "ready", sessionStatus: "Opening OwnBot…" }));
  await vi.waitFor(() => expect(bridge.openServer).toHaveBeenCalledOnce());
});

test("expired sign-in presents Try again and Cancel returns to sign-in", async () => {
  const { bridge, update } = fake({ serverOrigin: origin });
  const screen = await show(bridge);
  await click(button(screen, "Sign in"));
  await settled(() => update({ phase: "failed", sessionStatus: "Sign-in timed out. Try again." }));
  expect(avatar(screen)).toBe("failed");
  expect(screen.textContent).toContain("Sign-in timed out.");
  await click(button(screen, "Try again"));
  expect(avatar(screen)).toBe("waiting");
  await click(button(screen, "Cancel"));
  expect(bridge.cancelSignIn).toHaveBeenCalledOnce();
  expect(title(screen)).toBe("Sign in");
  expect(screen.textContent).toContain("Sign-in canceled.");
});

test("offline recovery backs off, pauses while hidden, and permits manual retry or a new server", async () => {
  const { bridge, update } = fake({
    serverOrigin: origin, phase: "offline", visible: false, sessionStatus: "Server unavailable.",
  });
  const screen = await show(bridge);
  vi.useFakeTimers({ toFake: ["setTimeout", "clearTimeout"] });
  await act(async () => update({ visible: true }));
  expect(title(screen)).toBe("Server unavailable");
  expect(avatar(screen)).toBe("failed");
  await act(async () => { await vi.advanceTimersByTimeAsync(2_000); });
  expect(bridge.retryLoad).toHaveBeenLastCalledWith(true);
  await act(async () => update({ phase: "offline" }));
  await act(async () => { await vi.advanceTimersByTimeAsync(3_999); });
  expect(bridge.retryLoad).toHaveBeenCalledOnce();
  await act(async () => {
    hidden = true;
    document.dispatchEvent(new window.Event("visibilitychange"));
  });
  await act(async () => { await vi.advanceTimersByTimeAsync(20_000); });
  expect(bridge.retryLoad).toHaveBeenCalledOnce();
  await act(async () => {
    hidden = false;
    document.dispatchEvent(new window.Event("visibilitychange"));
    button(screen, "Retry").click();
  });
  expect(bridge.retryLoad).toHaveBeenLastCalledWith(false);
  await act(async () => update({ phase: "offline" }));
  await act(async () => button(screen, "Change server").click());
  expect(bridge.changeServer).toHaveBeenCalledOnce();
  expect(title(screen)).toBe("Choose server");
});

test("first launch hatches the avatar and a click skips the rest of the reveal", async () => {
  reduced = false;
  vi.stubGlobal("requestAnimationFrame", () => 1);
  vi.stubGlobal("cancelAnimationFrame", () => {});
  vi.stubGlobal("IntersectionObserver", class {
    observe() {}
    unobserve() {}
  });
  const { bridge } = fake();
  const screen = await show(bridge);
  expect(avatar(screen)).toBe("hatch");
  expect(screen.querySelector('[data-intro="true"]')).not.toBeNull();
  await click(screen.querySelector("h1")!);
  expect(avatar(screen)).toBe("idle");
  expect(screen.querySelector('[data-intro="true"]')).toBeNull();
});

test("reduced motion starts on a still face and updates the screen without waiting for an exit", async () => {
  const { bridge, update } = fake();
  const screen = await show(bridge);
  expect(avatar(screen)).toBe("idle");
  expect(screen.querySelector("[data-motion-enabled]")?.getAttribute("data-motion-enabled")).toBe("false");
  expect(screen.querySelector("[data-intro]")).toBeNull();
  await settled(() => update({ phase: "signedOut", serverOrigin: origin, sessionStatus: "Signed out." }));
  expect(title(screen)).toBe("Signed out");
  expect(avatar(screen)).toBe("asleep");
  expect(screen.querySelector("[data-motion] svg")).not.toBeNull();
});

test("About shows version and updates and delegates the release page to the opener", async () => {
  const { bridge } = fake({ serverOrigin: origin, about: true, update: {
    tag: "desktop-v0.2.0", url: "https://github.com/example/ownbot/releases/tag/desktop-v0.2.0",
  } });
  const screen = await show(bridge);
  expect(title(screen)).toBe("About OwnBot");
  expect(screen.textContent).toContain("Version 0.1.0");
  expect(screen.textContent).toContain("A desktop update is available.");
  await click(button(screen, "View desktop-v0.2.0"));
  expect(bridge.openRelease).toHaveBeenCalledOnce();
  await click(screen.querySelector('[role="switch"]')!);
  expect(bridge.setUpdateChecks).toHaveBeenCalledWith(false);
  await click(button(screen, "Back"));
  expect(title(screen)).toBe("Sign in");
});

test("an older server shows the update screen with retry and change server", async () => {
  const { bridge, update } = fake({
    serverOrigin: origin, phase: "updateRequired", sessionStatus: "Update the OwnBot server to use the desktop app.",
  });
  const screen = await show(bridge);
  expect(title(screen)).toBe("This server needs an update");
  expect(screen.textContent).toContain("Update the OwnBot server");
  expect(avatar(screen)).toBe("failed");
  expect(screen.textContent).not.toContain("Sign in");
  await click(button(screen, "Retry"));
  expect(bridge.retryLoad).toHaveBeenCalledWith(false);
  await act(async () => update({ phase: "updateRequired" }));
  await click(button(screen, "Change server"));
  expect(title(screen)).toBe("Choose server");
});

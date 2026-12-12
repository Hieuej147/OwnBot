/// <reference lib="dom" />

import { randomUUID } from "node:crypto";
import { spawn } from "node:child_process";
import { createInterface } from "node:readline";
import {
  createTeachStepFilter, TEACH_DURATION_MS, TEACH_MAX_RECORDING_BYTES, TEACH_MAX_STEPS, TEACH_NAVIGATION_KEYS, TeachStepSchema,
  type CaptureCommand, type CaptureReply, type TeachProtectedInputResult, type TeachStep,
} from "../../../packages/contracts/src/teach-task.ts";
import type { createCdp } from "./desktop-operations.ts";

type Cdp = ReturnType<typeof createCdp>;
const TAB_LIMIT = 8;
const SCAN_INTERVAL_MS = 1_000;

export function recordDesktopTeachingLine(line: string, add: (value: unknown) => void) {
  const focus = /^focus (browser|desktop)$/.exec(line);
  if (focus) { add({ kind: "desktop_focus", app: focus[1] }); return; }
  const pointer = /^pointer (down|up) (left|middle|right) ([0-9]{1,4}) ([0-9]{1,3})$/.exec(line);
  if (pointer) add({ kind: "desktop_pointer", action: pointer[1], button: pointer[2], x: Number(pointer[3]), y: Number(pointer[4]) });
}

export async function watchTeachingDesktop(signal: AbortSignal, add: (value: unknown) => void) {
  signal.throwIfAborted();
  const child = spawn("/usr/local/bin/ownbot-teach-desktop", [], { stdio: ["ignore", "pipe", "ignore"], signal });
  const lines = createInterface({ input: child.stdout, crlfDelay: Infinity });
  let timeout: ReturnType<typeof setTimeout> | undefined;
  const ready = new Promise<void>((resolve, reject) => {
    timeout = setTimeout(() => reject(new Error("Desktop teaching did not start")), 2_000);
    child.once("error", reject);
    child.once("exit", () => reject(new Error("Desktop teaching stopped")));
    lines.on("line", (line) => {
      if (signal.aborted) return;
      if (line === "focus browser" || line === "focus desktop") resolve();
      recordDesktopTeachingLine(line, add);
    });
  });
  try { await ready; } finally { clearTimeout(timeout); }
}

/** Runs in Chromium's isolated world. Only the filtered event shape crosses the CDP binding. */
export function installTeachingListener(send: (event: unknown) => void, navigationKeys: readonly string[]) {
  if (!["http:", "https:"].includes(location.protocol)) return;
  const visible = () => document.visibilityState === "visible";
  let privatePage = false;
  let privateInput = false;
  const emitPage = () => {
    if (window === window.top && visible()) send(privateInput ? { kind: "page", masked: true } : { kind: "page", host: location.hostname });
  };
  const interactive = "a[href],button,select,input,textarea,[role]";
  const sensitive = "input[type=password],input[autocomplete*='password' i], input[autocomplete*='one-time-code' i], input[autocomplete*='cc-' i]";
  const protectedField = (element: Element) => element.matches(sensitive) ||
    ["name", "id", "aria-label", "placeholder"].some((name) =>
      /password|passphrase|passcode|one[-_ ]?time|otp|pin[-_ ]?code|verification[-_ ]?code|security[-_ ]?code|secret|token/i.test(element.getAttribute(name) ?? "")) ||
    (getComputedStyle(element).getPropertyValue("-webkit-text-security") || "none") !== "none";
  const isProtected = (event: Event) =>
    event.composedPath().some((node) => node instanceof Element && protectedField(node));
  const focus = (event: FocusEvent) => { if (event.isTrusted) privatePage ||= isProtected(event); };
  let lastClick = -Infinity;
  const click = (event: MouseEvent) => {
    if (!event.isTrusted || event.button !== 0 || !visible()) return;
    const clickedAt = performance.now();
    if (clickedAt - lastClick < 100) return;
    lastClick = clickedAt;
    const target = event.composedPath().find((node): node is Element => node instanceof Element && node.matches(interactive));
    if (!target) return;
    privatePage ||= protectedField(target) || document.querySelector(sensitive) !== null;
    if (privatePage) return;
    const tag = target.tagName;
    const role = tag === "A" ? "link" : tag === "BUTTON" ? "button" : tag === "SELECT" ? "select" :
      tag === "INPUT" || tag === "TEXTAREA" ? "field" : target.getAttribute("role");
    if (!role || target.closest("[contenteditable]:not([contenteditable=false])")) return;
    // Never read a control's value, including submit buttons and selected options.
    const label = privateInput ? "" : target.getAttribute("aria-label") ?? (role === "field" || role === "select" ? "" : target.textContent ?? "");
    send({ kind: "click", role, label: label.slice(0, 120).replace(/\s+/g, " ").trim() });
  };
  const key = (event: KeyboardEvent) => {
    if (!event.isTrusted || !visible() || event.repeat || ["Control", "Alt", "Shift", "Meta"].includes(event.key)) return;
    const secret = isProtected(event);
    privatePage ||= secret;
    if (!secret && navigationKeys.includes(event.key) && !event.isComposing) {
      send({ kind: "key", key: event.key });
      return;
    }
    privateInput = true;
    send({ kind: "key", masked: true, ...(secret ? { sensitive: true } : {}) });
  };
  // Native IME, autofill, and noVNC clipboard input can change a field without a keydown.
  const input = (event: Event) => {
    if (!event.isTrusted || !visible()) return;
    const secret = isProtected(event);
    privatePage ||= secret;
    privateInput = true;
    send({ kind: "key", masked: true, ...(secret ? { sensitive: true } : {}) });
  };
  const clipboard = (event: ClipboardEvent) => {
    if (!event.isTrusted || !visible()) return;
    privateInput = true;
    send({ kind: "clipboard", action: event.type, masked: true });
  };
  let held: string | undefined;
  let lastMove = -Infinity;
  const pointer = (event: PointerEvent) => {
    if (!event.isTrusted || !visible() || event.isPrimary === false) return;
    const action = event.type === "pointerdown" ? "down" : event.type === "pointermove" ? "move" : "up";
    if (action === "down") held = ["left", "middle", "right"][event.button];
    if (!held || (action === "move" && (!event.buttons || performance.now() - lastMove < 150))) return;
    if (action === "move") lastMove = performance.now();
    // Coordinates could reveal which buttons were pressed on an on-screen security keypad.
    privatePage ||= isProtected(event) || document.querySelector(sensitive) !== null;
    if (privatePage) {
      send({ kind: "pointer", action, masked: true });
    } else {
      const coord = (n: number) => Math.min(8192, Math.max(0, Math.round(n)));
      send({ kind: "pointer", action, button: held, x: coord(event.clientX), y: coord(event.clientY) });
    }
    if (action === "up") held = undefined;
  };
  let lastWheel = -Infinity;
  const wheel = (event: WheelEvent) => {
    if (!event.isTrusted || !visible() || (!event.deltaX && !event.deltaY) || performance.now() - lastWheel < 150) return;
    lastWheel = performance.now();
    const direction = Math.abs(event.deltaX) > Math.abs(event.deltaY)
      ? event.deltaX < 0 ? "left" : "right" : event.deltaY < 0 ? "up" : "down";
    send({ kind: "scroll", direction });
  };
  const listeners = {
    visibilitychange: emitPage, focusin: focus, click, keydown: key, input, copy: clipboard, cut: clipboard, paste: clipboard,
    pointerdown: pointer, pointermove: pointer, pointerup: pointer, pointercancel: pointer, wheel,
  } as const;
  for (const [name, listener] of Object.entries(listeners)) addEventListener(name, listener as EventListener, true);
  emitPage();
  return () => {
    for (const [name, listener] of Object.entries(listeners)) removeEventListener(name, listener as EventListener, true);
  };
}

export function createTeachingCapture(
  watch: (signal: AbortSignal, add: (value: unknown) => void) => Promise<void>,
  redact: (text: string) => string,
) {
  type Capture = {
    id: string; abort: AbortController; timer: ReturnType<typeof setTimeout>;
    steps: TeachStep[]; truncated: boolean; stopped: boolean; bytes: number;
    add(value: unknown): void;
    inputPending: boolean;
  };
  let active: Capture | undefined;

  function clear() {
    if (!active) return;
    const current = active;
    active = undefined;
    clearTimeout(current.timer);
    current.abort.abort();
    current.steps.length = 0;
  }

  return {
    get busy() { return !!active && !active.stopped; },
    clear,
    async protectedInput(id: string, fill: (signal: AbortSignal) => Promise<boolean>): Promise<TeachProtectedInputResult> {
      const current = active;
      if (!current || current.id !== id || current.stopped || current.abort.signal.aborted) return { status: "not_found" };
      if (current.inputPending) return { status: "busy" };
      current.inputPending = true;
      // Mask before delivery so an immediate page reaction cannot become a recorded label.
      current.add({ kind: "protected_input", masked: true });
      try {
        return { status: await fill(current.abort.signal) ? "ok" : "refused" };
      } catch {
        return { status: "unavailable" };
      } finally {
        current.inputPending = false;
      }
    },
    async command({ id, action }: CaptureCommand): Promise<CaptureReply> {
      if (action === "start") {
        if (active) return { status: active.id === id && !active.stopped ? "ok" : "busy" };
        const abort = new AbortController();
        const timer = setTimeout(clear, TEACH_DURATION_MS);
        timer.unref();
        const filter = createTeachStepFilter(redact);
        const current: Capture = {
          id, abort, timer, steps: [], truncated: false, stopped: false, bytes: 48, inputPending: false,
          add(value) {
            if (active !== current || abort.signal.aborted || current.truncated) return;
            const parsed = TeachStepSchema.safeParse(value);
            if (!parsed.success) return;
            const step = filter(parsed.data);
            const previous = current.steps.at(-1);
            if ((step.kind === "page" || step.kind === "desktop_focus" || (step.kind === "key" && "masked" in step)) &&
                JSON.stringify(step) === JSON.stringify(previous)) return;
            const bytes = Buffer.byteLength(JSON.stringify(step)) + 1;
            if (current.steps.length >= TEACH_MAX_STEPS || current.bytes + bytes > TEACH_MAX_RECORDING_BYTES) {
              current.truncated = true;
              return;
            }
            current.steps.push(step);
            current.bytes += bytes;
          },
        };
        active = current;
        try {
          await watch(abort.signal, current.add);
          if (active === current) return { status: "ok" };
        } catch {
          if (active === current) clear();
        }
        return { status: "unavailable" };
      }
      if (!active || active.id !== id) return { status: "not_found" };
      if (action === "discard") {
        clear();
        return { status: "ok" };
      }
      if (active.inputPending) return { status: "busy" };
      active.stopped = true;
      active.abort.abort();
      return { status: "recorded", recording: { steps: active.steps.map(createTeachStepFilter(redact)), truncated: active.truncated } };
    },
  };
}

export async function watchTeachingBrowser(cdp: Cdp, recording: AbortSignal, add: (value: unknown) => void) {
  const signal = AbortSignal.any([recording, cdp.signal]);
  const binding = `ownbotTeach${randomUUID().replaceAll("-", "")}`;
  type Tab = { sessionId: string; script?: string; contexts: Set<number> };
  const sessions = new Map<string, Tab>();
  const cleanupName = `${binding}Cleanup`;
  const expression = `globalThis.${cleanupName} ??= (${installTeachingListener.toString()})(event => globalThis.${binding}?.(JSON.stringify(event)), ${JSON.stringify(TEACH_NAVIGATION_KEYS)}); void 0`;
  let timer: ReturnType<typeof setTimeout> | undefined;
  const unsubscribe = cdp.subscribe(({ method, sessionId, params }) => {
    if (signal.aborted || !sessionId) return;
    const tab = [...sessions.values()].find((tab) => tab.sessionId === sessionId);
    if (!tab) return;
    if (method === "Runtime.executionContextsCleared") tab.contexts.clear();
    if (method === "Runtime.executionContextDestroyed") tab.contexts.delete((params as { executionContextId: number }).executionContextId);
    if (method !== "Runtime.bindingCalled") return;
    const event = params as { name: string; payload: string; executionContextId: number };
    if (event.name !== binding || typeof event.payload !== "string" || event.payload.length > 1024) return;
    tab.contexts.add(event.executionContextId);
    try { add(JSON.parse(event.payload)); } catch { /* Ignore malformed browser events. */ }
  });

  function detach({ sessionId, script, contexts }: Tab) {
    // Disable the binding before detaching. A page that stays open can still hold its isolated world.
    const teardown = async () => {
      const deadline = AbortSignal.timeout(1_000);
      await cdp.call("Runtime.removeBinding", { name: binding }, sessionId, deadline).catch(() => undefined);
      if (script) await cdp.call("Page.removeScriptToEvaluateOnNewDocument", { identifier: script }, sessionId, deadline).catch(() => undefined);
      await Promise.all([...contexts].map((contextId) => cdp.call("Runtime.evaluate", {
        contextId, expression: `globalThis.${cleanupName}?.()`,
      }, sessionId, deadline).catch(() => undefined)));
      await cdp.call("Target.detachFromTarget", { sessionId }, undefined, AbortSignal.timeout(1_000)).catch(() => undefined);
    };
    void teardown();
  }

  function cleanUp() {
    clearTimeout(timer);
    unsubscribe();
    for (const tab of sessions.values()) detach(tab);
    sessions.clear();
    recording.removeEventListener("abort", cleanUp);
    cdp.signal.removeEventListener("abort", cleanUp);
  }
  recording.addEventListener("abort", cleanUp, { once: true });
  cdp.signal.addEventListener("abort", cleanUp, { once: true });

  async function attach(targetId: string, deadline: AbortSignal) {
    // Allow the attach reply to arrive even if stopped, so the session can be detached.
    const { sessionId } = await cdp.call<{ sessionId: string }>("Target.attachToTarget", { targetId, flatten: true }, undefined, AbortSignal.timeout(1_500));
    const tab: Tab = { sessionId, contexts: new Set() };
    if (deadline.aborted) { detach(tab); return; }
    sessions.set(targetId, tab);
    try {
      await cdp.call("Runtime.enable", {}, sessionId, deadline);
      await cdp.call("Page.enable", {}, sessionId, deadline);
      await cdp.call("Runtime.addBinding", { name: binding, executionContextName: binding }, sessionId, deadline);
      const { identifier } = await cdp.call<{ identifier: string }>("Page.addScriptToEvaluateOnNewDocument", { source: expression, worldName: binding }, sessionId, deadline);
      tab.script = identifier;
      const { frameTree } = await cdp.call<{ frameTree: { frame: { id: string } } }>("Page.getFrameTree", {}, sessionId, deadline);
      const { executionContextId } = await cdp.call<{ executionContextId: number }>("Page.createIsolatedWorld", {
        frameId: frameTree.frame.id, worldName: binding,
      }, sessionId, deadline);
      tab.contexts.add(executionContextId);
      const evaluated = await cdp.call<{ exceptionDetails?: unknown }>("Runtime.evaluate", {
        expression, contextId: executionContextId, returnByValue: true,
      }, sessionId, deadline);
      if (evaluated.exceptionDetails) throw new Error("Could not install the teaching observer.");
    } catch (error) {
      if (sessions.delete(targetId)) detach(tab);
      throw error;
    }
  }

  async function scan() {
    const deadline = AbortSignal.any([signal, AbortSignal.timeout(2_000)]);
    const { targetInfos } = await cdp.call<{ targetInfos: { type: string; subtype?: string; targetId: string }[] }>("Target.getTargets", {}, undefined, deadline);
    const tabs = targetInfos.filter((target) => target.type === "page" && !target.subtype).slice(0, TAB_LIMIT);
    const present = new Set(tabs.map(({ targetId }) => targetId));
    for (const [targetId, tab] of sessions) {
      if (present.has(targetId)) continue;
      sessions.delete(targetId);
      detach(tab);
    }
    const attached = await Promise.allSettled(tabs.filter(({ targetId }) => !sessions.has(targetId)).map(({ targetId }) => attach(targetId, deadline)));
    if (attached.some((result) => result.status === "rejected") && sessions.size === 0) throw new Error("Could not watch the browser.");
  }

  function schedule() {
    if (signal.aborted) return;
    timer = setTimeout(() => { void scan().catch(() => undefined).finally(schedule); }, SCAN_INTERVAL_MS);
    timer.unref();
  }

  try {
    signal.throwIfAborted();
    await scan();
    schedule();
  } catch (error) {
    cleanUp();
    throw error;
  }
}

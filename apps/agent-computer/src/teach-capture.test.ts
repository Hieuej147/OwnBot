import { PassThrough, Writable } from "node:stream";
import { runInNewContext } from "node:vm";
import { afterEach, expect, test, vi } from "vitest";
import { TEACH_DURATION_MS, TEACH_MAX_RECORDING_BYTES, TEACH_MAX_STEPS, TEACH_NAVIGATION_KEYS } from "../../../packages/contracts/src/teach-task.ts";
import { createCdp } from "./desktop-operations.ts";
import { createTeachingCapture, installTeachingListener, recordDesktopTeachingLine, watchTeachingBrowser } from "./teach-capture.ts";

const id = "11111111-1111-4111-8111-111111111111";
const other = "22222222-2222-4222-8222-222222222222";
const click = { kind: "click", role: "button", label: "Export" };

function capture() {
  let add!: (value: unknown) => void;
  const recorder = createTeachingCapture(async (_signal, record) => { add = record; }, (text) => text.replaceAll("sealed-secret", "[redacted]"));
  return { recorder, emit: (value: unknown) => add(value) };
}

afterEach(() => vi.useRealTimers());

test("scopes capture, freezes the recording on stop, and deletes it on discard or expiry", async () => {
  vi.useFakeTimers();
  const { recorder, emit } = capture();
  expect(await recorder.command({ id, action: "start" })).toEqual({ status: "ok" });
  expect(recorder.busy).toBe(true);
  expect(await recorder.command({ id: other, action: "start" })).toEqual({ status: "busy" });
  expect(await recorder.command({ id: other, action: "stop" })).toEqual({ status: "not_found" });
  emit(click);
  expect(await recorder.command({ id, action: "stop" })).toEqual({ status: "recorded", recording: { steps: [click], truncated: false } });
  expect(recorder.busy).toBe(false);
  emit(click);
  expect(await recorder.command({ id, action: "stop" })).toEqual({ status: "recorded", recording: { steps: [click], truncated: false } });
  expect(await recorder.command({ id, action: "discard" })).toEqual({ status: "ok" });
  expect(await recorder.command({ id, action: "stop" })).toEqual({ status: "not_found" });
  await recorder.command({ id: other, action: "start" });
  await vi.advanceTimersByTimeAsync(TEACH_DURATION_MS);
  expect(await recorder.command({ id: other, action: "stop" })).toEqual({ status: "not_found" });
});

test("caps events and UTF-8 bytes and redacts protected fill values echoed in controls", async () => {
  for (const label of ["sealed-secret", "界".repeat(120)]) {
    const { recorder, emit } = capture();
    await recorder.command({ id, action: "start" });
    emit({ kind: "key", value: "password" });
    emit({ ...click, label, value: "unexpected-field-value" });
    for (let index = 0; index <= TEACH_MAX_STEPS; index++) emit({ ...click, label });
    const result = await recorder.command({ id, action: "stop" });
    if (result.status !== "recorded") throw new Error("Expected recording");
    expect(result.recording.truncated).toBe(true);
    expect(Buffer.byteLength(JSON.stringify(result.recording))).toBeLessThanOrEqual(TEACH_MAX_RECORDING_BYTES);
    expect(result.recording.steps.length).toBeLessThanOrEqual(TEACH_MAX_STEPS);
    expect(result.recording.steps[0]).toEqual({ ...click, label: label === "sealed-secret" ? "[redacted]" : label });
    expect(JSON.stringify(result)).not.toMatch(/sealed-secret|unexpected-field-value|password/);
    recorder.clear();
  }
});

test("captures trusted control clicks through the isolated script without reading a field value", () => {
  const emit = vi.fn();
  let passwordPage = false;
  let time = 0;
  const listeners = new Map<string, (value: object) => void>();
  class Element {
    constructor(readonly tagName: string, readonly secret = false) {}
    get value(): never { throw new Error("Capture read a value"); }
    get textContent() { return "Export"; }
    matches(selector: string) { return !selector.startsWith("input[type=password]") || this.secret; }
    closest() { return null; }
    getAttribute() { return null; }
  }
  const window = {};
  Object.assign(window, { top: window });
  const cleanup = runInNewContext(`(${installTeachingListener.toString()})(emit, keys)`, {
    emit, keys: TEACH_NAVIGATION_KEYS, window, Element, location: { protocol: "https:", hostname: "crm.example", href: "https://crm.example?secret=token" },
    document: { visibilityState: "visible", querySelector: () => passwordPage ? {} : null },
    getComputedStyle: () => ({ getPropertyValue: () => "none" }),
    performance: { now: () => time += 150 },
    addEventListener: (event: string, listener: (value: object) => void) => listeners.set(event, listener),
    removeEventListener: (event: string) => listeners.delete(event),
  }) as () => void;
  const press = (target: Element, isTrusted = true) => listeners.get("click")?.({ isTrusted, button: 0, composedPath: () => [target] });
  press(new Element("BUTTON"), false);
  press(new Element("INPUT"));
  press(new Element("BUTTON"));
  listeners.get("focusin")?.({ composedPath: () => [new Element("INPUT", true)] });
  press(new Element("INPUT", true));
  passwordPage = true;
  press(new Element("BUTTON"));
  passwordPage = false;
  press(new Element("BUTTON"));
  expect(emit.mock.calls).toEqual([[{ kind: "page", host: "crm.example" }], [{ kind: "click", role: "field", label: "" }], [click]]);
  expect(listeners.has("input")).toBe(true);
  expect(listeners.has("keydown")).toBe(true);
  cleanup();
  expect(listeners.size).toBe(0);
});

test("captures keyboard, pointer, wheel and clipboard without exporting password or OTP text", () => {
  const emit = vi.fn();
  const listeners = new Map<string, (event: object) => void>();
  class Element {
    constructor(readonly purpose: string) {}
    matches(selector: string) { return selector.includes("type=password") && this.purpose === "password"; }
    getAttribute(name: string) { return name === "name" && this.purpose === "verification_code" ? this.purpose : null; }
    get value(): never { throw new Error("Capture accessed a field value"); }
  }
  const window = {};
  Object.assign(window, { top: window });
  runInNewContext(`(${installTeachingListener.toString()})(emit, keys)`, {
    emit, keys: TEACH_NAVIGATION_KEYS, window, Element, location: { protocol: "https:", hostname: "auth.example" },
    document: { visibilityState: "visible", querySelector: () => null },
    getComputedStyle: () => ({ getPropertyValue: () => "none" }),
    performance: { now: () => 500 },
    addEventListener: (name: string, listener: (event: object) => void) => listeners.set(name, listener),
  });
  const fire = (type: string, purpose: string, properties: object) =>
    listeners.get(type)?.(Object.defineProperties({ type, isTrusted: true, composedPath: () => [new Element(purpose)] },
      Object.getOwnPropertyDescriptors(properties)));
  fire("pointerdown", "ordinary", { button: 0, clientX: 123, clientY: 64 });
  fire("pointerup", "ordinary", { button: 0, clientX: 123, clientY: 64 });
  fire("keydown", "ordinary", { key: "Tab" });
  fire("keydown", "password", { key: "Enter" });
  for (const key of "private-unlabelled-passphrase") fire("keydown", "ordinary", { key });
  for (const key of "583104") fire("keydown", "verification_code", { key });
  fire("paste", "verification_code", { get clipboardData() { throw new Error("Read clipboard contents"); } });
  fire("pointerdown", "verification_code", { button: 0, clientX: 612, clientY: 738 });
  fire("pointerup", "ordinary", { button: 0, clientX: 614, clientY: 740 });
  fire("wheel", "ordinary", { deltaX: 0, deltaY: 300 });
  expect(emit.mock.calls.flat()).toEqual(expect.arrayContaining([
    { kind: "key", key: "Tab" }, { kind: "key", masked: true, sensitive: true }, { kind: "key", masked: true },
    { kind: "clipboard", action: "paste", masked: true },
    { kind: "pointer", action: "down", button: "left", x: 123, y: 64 },
    { kind: "pointer", action: "down", masked: true }, { kind: "pointer", action: "up", masked: true },
    { kind: "scroll", direction: "down" },
  ]));
  expect(JSON.stringify(emit.mock.calls)).not.toMatch(/private-unlabelled-passphrase|583104|Enter|612|738|614|740/);
});

test("records a single mask before the private input write and rejects input for a stale recording", async () => {
  const { recorder, emit } = capture();
  const fill = vi.fn(async () => {
    emit({ ...click, label: "Echo of private input" });
    return true;
  });
  expect(await recorder.protectedInput(id, fill)).toEqual({ status: "not_found" });
  await recorder.command({ id, action: "start" });
  expect(await recorder.protectedInput(other, fill)).toEqual({ status: "not_found" });
  expect(await recorder.protectedInput(id, fill)).toEqual({ status: "ok" });
  expect(await recorder.command({ id, action: "stop" })).toEqual({
    status: "recorded", recording: { truncated: false, steps: [
      { kind: "protected_input", masked: true }, { ...click, label: "" },
    ] },
  });
  expect(await recorder.protectedInput(id, fill)).toEqual({ status: "not_found" });
  expect(fill).toHaveBeenCalledTimes(1);
  recorder.clear();
});

test("records desktop focus and root clicks while masking actions around protected input", async () => {
  const { recorder, emit } = capture();
  const desktop = (line: string) => recordDesktopTeachingLine(line, emit);
  await recorder.command({ id, action: "start" });
  desktop("focus desktop");
  desktop("pointer down left 300 200");
  desktop("focus browser");
  desktop("focus private-window-title");
  desktop("key pasted-sentinel");
  const secret = "protected-value-sentinel";
  expect(await recorder.protectedInput(id, async () => {
    emit({ ...click, label: secret });
    emit({ kind: "page", host: `${secret}.test` });
    desktop("pointer up left 712 631");
    return true;
  })).toEqual({ status: "ok" });
  const result = await recorder.command({ id, action: "stop" });
  expect(result).toEqual({ status: "recorded", recording: { truncated: false, steps: [
    { kind: "desktop_focus", app: "desktop" },
    { kind: "desktop_pointer", action: "down", button: "left", x: 300, y: 200 },
    { kind: "desktop_focus", app: "browser" },
    { kind: "protected_input", masked: true },
    { ...click, label: "" },
    { kind: "page", masked: true },
    { kind: "desktop_pointer", action: "up", masked: true },
  ] } });
  expect(JSON.stringify(result)).not.toMatch(/protected-value-sentinel|pasted-sentinel|private-window-title|712|631/);
  recorder.clear();
});

test("attaches the observer to the current tab and to future documents without issuing browser actions", async () => {
  const messages = new PassThrough();
  const calls: string[] = [];
  let binding = "";
  const replies: Record<string, unknown> = {
    "Target.getTargets": { targetInfos: [{ type: "page", targetId: "tab" }, { type: "service_worker", targetId: "worker" }] },
    "Target.attachToTarget": { sessionId: "attached" },
    "Page.addScriptToEvaluateOnNewDocument": { identifier: "script" },
    "Page.getFrameTree": { frameTree: { frame: { id: "top-frame" } } },
    "Page.createIsolatedWorld": { executionContextId: 8 },
  };
  let markDetached!: () => void;
  const detached = new Promise<void>((resolve) => { markDetached = resolve; });
  const input = new Writable({ write(chunk: Buffer, _encoding, callback) {
    const { id, method, params, sessionId } = JSON.parse(chunk.toString().slice(0, -1)) as {
      id: number; method: string; params: Record<string, unknown>; sessionId?: string;
    };
    calls.push(method);
    if (method === "Target.attachToTarget") expect(params.targetId).toBe("tab");
    if (method === "Runtime.addBinding") binding = String(params.name);
    if (method === "Page.addScriptToEvaluateOnNewDocument" || method === "Page.createIsolatedWorld") expect(params.worldName).toBe(binding);
    if (method === "Runtime.evaluate" && !calls.includes("Runtime.removeBinding")) {
      expect(sessionId).toBe("attached");
      expect(params.contextId).toBe(8);
      expect(params.expression).toEqual(expect.stringContaining("installTeachingListener"));
    }
    messages.write(`${JSON.stringify({ id, result: replies[method] ?? {} })}\0`);
    if (method === "Target.detachFromTarget") markDetached();
    callback();
  } });
  const cdp = createCdp(input, messages);
  const recording = new AbortController();
  const add = vi.fn();
  const bindingEvent = (name: string, sessionId: string, step: unknown) => {
    messages.write(`${JSON.stringify({ method: "Runtime.bindingCalled", sessionId,
      params: { name, executionContextId: 8, payload: JSON.stringify(step) },
    })}\0`);
  };
  try {
    await watchTeachingBrowser(cdp, recording.signal, add);
    // Chromium runs scripts for new documents only on sessions with the Page domain enabled.
    expect(calls).toEqual(["Target.getTargets", "Target.attachToTarget", "Runtime.enable", "Page.enable", "Runtime.addBinding",
      "Page.addScriptToEvaluateOnNewDocument", "Page.getFrameTree", "Page.createIsolatedWorld", "Runtime.evaluate"]);
    bindingEvent(binding, "foreign-tab", click);
    bindingEvent("foreign-binding", "attached", click);
    bindingEvent(binding, "attached", click);
    expect(add).toHaveBeenCalledExactlyOnceWith(click);
    recording.abort();
    bindingEvent(binding, "attached", click);
    await detached;
    expect(add).toHaveBeenCalledTimes(1);
    expect(calls.slice(-4)).toEqual(["Runtime.removeBinding", "Page.removeScriptToEvaluateOnNewDocument", "Runtime.evaluate", "Target.detachFromTarget"]);
  } finally {
    recording.abort();
    cdp.disconnect();
  }
});

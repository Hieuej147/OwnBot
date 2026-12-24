import { once } from "node:events";
import { readFileSync, writeFileSync } from "node:fs";
import { copyFile, mkdtemp, readdir, rm, stat, writeFile } from "node:fs/promises";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { PassThrough } from "node:stream";
import { runInNewContext } from "node:vm";
import { expect, test } from "vitest";
import { DESKTOP_RESPONSE_LIMIT, DesktopBrowserActSchema, DesktopOperationSchema, DesktopResultSchema } from "../../../packages/contracts/src/sandbox-desktop.ts";
import { createCdp, createDesktopOperations } from "./desktop-operations.ts";

type Request = { id: number; method: string; params: Record<string, unknown>; sessionId?: string };
const url = "https://example.test/";

test("delivers a split CDP reply larger than 8 MiB and keeps the connection open", async ({ onTestFinished }) => {
  const input = new PassThrough();
  const output = new PassThrough();
  const cdp = createCdp(input, output);
  onTestFinished(cdp.disconnect);

  const requested = once(input, "data");
  const reply = cdp.call<{ text: string }>("Accessibility.getFullAXTree");
  const [request] = await requested;
  const { id } = JSON.parse(request.subarray(0, -1).toString()) as Request;
  const text = "abcdefgh🌏".repeat(850_000);
  const message = Buffer.from(`${JSON.stringify({ id, result: { text } })}\0`);
  for (let offset = 0; offset < message.length; offset += 4093) {
    output.write(message.subarray(offset, offset + 4093));
  }
  const received = await reply;
  expect(received.text === text).toBe(true);

  const nextRequested = once(input, "data");
  const nextReply = cdp.call("Browser.getVersion");
  const [nextRequest] = await nextRequested;
  const next = JSON.parse(nextRequest.subarray(0, -1).toString()) as Request;
  output.write(`${JSON.stringify({ id: next.id, result: { product: "Chromium" } })}\0`);
  await expect(nextReply).resolves.toEqual({ product: "Chromium" });
});

test("dispatches many CDP replies and events from one chunk and retains a partial message", async ({ onTestFinished }) => {
  const input = new PassThrough();
  const output = new PassThrough();
  const cdp = createCdp(input, output);
  onTestFinished(cdp.disconnect);

  const requests: Request[] = [];
  input.on("data", (chunk: Buffer) => requests.push(JSON.parse(chunk.subarray(0, -1).toString())));
  const events: unknown[] = [];
  cdp.onEvent(({ params }) => events.push(params));
  const results = Array.from({ length: 128 }, (_, index) => index);
  const replies = Promise.all(results.map((index) => cdp.call("Test.command", { index })));
  const messages = requests.map(({ id, params: { index } }) =>
    `${JSON.stringify({ id, result: index })}\0${JSON.stringify({ method: "Test.event", params: index })}\0`);
  output.write(messages.join("") + JSON.stringify({ method: "Test.event", params: "last" }));
  expect(events).toEqual(results);
  output.write("\0");
  expect(events).toEqual([...results, "last"]);
  await expect(replies).resolves.toEqual(results);
});

function script(reply: (request: Request, event: (method: string, params: unknown, sessionId?: string) => void) => unknown,
  staging?: string) {
  const input = new PassThrough();
  const output = new PassThrough();
  const calls: Request[] = [];
  const cdp = createCdp(input, output);
  input.on("data", (chunk: Buffer) => {
    const request = JSON.parse(chunk.toString().slice(0, -1)) as Request;
    calls.push(request);
    const result = reply(request, (method, params, sessionId) => {
      output.write(JSON.stringify({ method, params, sessionId }) + "\0");
    });
    output.write(JSON.stringify({ id: request.id, result }) + "\0");
  });
  return { calls, cdp, operate: createDesktopOperations(() => cdp, "test-key", staging) };
}

test("protected input reaches only the focused HTTPS secret field and keeps the screen readable", async () => {
  const secret = "input-sentinel-524883";
  class HTMLInputElement {
    readonly isConnected = true;
    value = "";
    constructor(readonly type: string, readonly name = "") {}
    matches() { return false; }
    getClientRects() { return [{}]; }
    getAttribute(name: string) { return name === "autocomplete" ? this.name : null; }
    dispatchEvent() {}
  }
  const ordinary = new HTMLInputElement("text");
  const password = new HTMLInputElement("password");
  const otp = new HTMLInputElement("text", "one-time-code");
  const document = { activeElement: ordinary, visibilityState: "visible", hasFocus: () => true };
  const context = { HTMLInputElement, document, isSecureContext: true, location: new URL(url), Event };
  let target: HTMLInputElement | undefined;
  let moveFocus = false;
  // Chromium's native setter is a prototype accessor.
  const values = new WeakMap<HTMLInputElement, string>();
  Object.defineProperty(HTMLInputElement.prototype, "value", {
    set(this: HTMLInputElement, value: string) { values.set(this, value); },
  });
  const { calls, operate } = script(({ method, params }) => {
    switch (method) {
      case "Target.getTargets": return { targetInfos: [{ targetId: "tab", type: "page" }] };
      case "Target.attachToTarget": return { sessionId: "tab" };
      case "Page.getFrameTree": return { frameTree: { frame: { id: "frame", loaderId: "document", url } } };
      case "Page.createIsolatedWorld": return { executionContextId: 1 };
      case "Runtime.evaluate": {
        if (typeof params.objectGroup !== "string") return { result: { value: { visible: true, focused: true } } };
        target = runInNewContext(String(params.expression), context) as HTMLInputElement | undefined;
        return { result: target ? { objectId: "focused-field" } : {} };
      }
      case "Runtime.callFunctionOn": {
        expect(params.objectId).toBe("focused-field");
        expect(params.functionDeclaration).not.toContain(secret);
        if (moveFocus) document.activeElement = otp;
        const fill = runInNewContext(`(${params.functionDeclaration})`, context) as (...args: string[]) => boolean;
        return { result: { value: fill.call(target, ...(params.arguments as Array<{ value: string }>).map(({ value }) => value)) } };
      }
      default: return {};
    }
  });
  const signal = AbortSignal.timeout(5_000);
  expect(await operate.protectedInput(secret, signal)).toBe(false);
  expect(JSON.stringify(calls)).not.toContain(secret);
  document.activeElement = password;
  moveFocus = true;
  expect(await operate.protectedInput(secret, signal)).toBe(false);
  expect(values.get(password)).toBeUndefined();
  expect(values.get(otp)).toBeUndefined();
  moveFocus = false;
  expect(await operate.protectedInput(secret, signal)).toBe(true);
  expect(values.get(otp)).toBe(secret);
  expect(operate.redact(`Echo ${secret}`)).toBe("Echo [redacted]");
  // Password fields stay drawn as dots, so the screen can still be read. The test host has no display.
  expect(await operate({ command: "observe" }, signal).catch(() => "screen read attempted")).toBe("screen read attempted");
});

// A login filled before a restart used to leave every page name blank on later boots.
test("a computer that filled a login on an earlier boot still reads page names", async () => {
  const { operate } = script(({ method, params }) => {
    switch (method) {
      case "Target.getTargets": return { targetInfos: [{ targetId: "tab", type: "page" }] };
      case "Target.attachToTarget": return { sessionId: "tab" };
      case "Page.getFrameTree": return { frameTree: { frame: { id: "frame", loaderId: "document", url } } };
      case "Page.createIsolatedWorld": return { executionContextId: 1 };
      case "Runtime.evaluate": return { result: { value: String(params.expression).includes("innerText")
        ? { text: "Welcome to the fixture", masked: [] }
        : { visible: true, focused: true, timeOrigin: 1, readyState: "complete", title: "Fixture", url } } };
      case "Accessibility.getFullAXTree": return { nodes: [control(1, "Sign in")] };
      default: return {};
    }
  });
  const result = await operate({ command: "snapshot" }, AbortSignal.timeout(5_000));
  expect(result).toMatchObject({ ok: true, url, title: "Fixture", tree: expect.stringContaining("Sign in") });
});

test("navigates the visible tab and returns the new page", async () => {
  let navigated = false;
  const { calls, operate } = script(({ method, params, sessionId }) => {
    switch (method) {
      case "Target.getTargets": return { targetInfos: ["hidden", "visible"].map((targetId) => ({ targetId, type: "page" })) };
      case "Target.attachToTarget": return { sessionId: params.targetId };
      case "Page.getFrameTree": return { frameTree: { frame: { id: "frame", loaderId: navigated ? "new" : "old", url: navigated ? url : "about:blank" } } };
      case "Page.createIsolatedWorld": return { executionContextId: 1 };
      case "Runtime.evaluate": return { result: { value: String(params.expression).includes("innerText") ? {
        text: "Welcome to the fixture", masked: [],
      } : {
        visible: sessionId === "visible", focused: sessionId === "visible", timeOrigin: navigated ? 2 : 1,
        readyState: "complete", title: "Fixture", url: navigated ? url : "about:blank",
      } } };
      case "Page.navigate": navigated = true; return { loaderId: "new" };
      case "Accessibility.getFullAXTree": return { nodes: [] };
      default: return {};
    }
  });
  const result = await operate({ command: "navigate", url }, AbortSignal.timeout(5_000));
  expect(calls.find((call) => call.method === "Page.navigate")?.sessionId).toBe("visible");
  expect(result).toMatchObject({ ok: true, url, title: "Fixture", tree: expect.stringContaining("Welcome to the fixture") });
});

function control(id: number, name: string, value?: string) {
  return { backendDOMNodeId: id, role: { value: value === undefined ? "button" : "textbox" }, name: { value: name }, value: { value } };
}

test("accepts workspace upload and keyboard typing while rejecting traversal", () => {
  expect(DesktopBrowserActSchema.safeParse({ actions: [
    { kind: "upload", ref: "e1", paths: ["/workspace/fixture.txt"] },
    { kind: "type", ref: "e2", text: "hello" },
  ] }).success).toBe(true);
  for (const path of ["../outside", "/workspace/../outside", "/outside/file"]) {
    expect(DesktopBrowserActSchema.safeParse({ actions: [{ kind: "upload", ref: "e1", paths: [path] }] }).success).toBe(false);
  }
});

test("binds cross-origin refs and keyboard input to the child document", async () => {
  let childLoader = "child-1";
  const child = "https://other.test/";
  const { calls, operate } = script(({ method, params, sessionId }, event) => {
    switch (method) {
      case "Target.getTargets": return { targetInfos: [{ targetId: "main", type: "page" }] };
      case "Target.attachToTarget": return { sessionId: "main" };
      case "Target.setAutoAttach":
        if (sessionId === "main") event("Target.attachedToTarget", {
          sessionId: "child-session", targetInfo: { type: "iframe", targetId: "child" },
        }, "main");
        return {};
      case "Page.getFrameTree": return { frameTree: { frame: sessionId === "child-session"
        ? { id: "child", parentId: "main", loaderId: childLoader, url: child }
        : { id: "main", loaderId: "main-1", url } } };
      case "Page.createIsolatedWorld": return { executionContextId: 1 };
      case "Accessibility.getFullAXTree": return { nodes: [control(1, sessionId === "child-session" ? "Child field" : "Top control")] };
      case "Runtime.evaluate": return { result: { value: String(params.expression).includes("ownbotFillValues")
        ? { text: "fixture" } : { visible: true, focused: true, readyState: "complete", url, title: "Fixture" } } };
      case "DOM.resolveNode": return { object: { objectId: "field" } };
      case "Runtime.callFunctionOn": return { result: { value: "done" } };
      default: return {};
    }
  });
  const signal = AbortSignal.timeout(8_000);
  const childRef = async () => {
    const snapshot = await operate({ command: "snapshot" }, signal);
    expect(snapshot).toMatchObject({ tree: expect.stringContaining("other.test") });
    return "elements" in snapshot ? snapshot.elements.find(({ name }) => name === "Child field")!.ref : "missing";
  };
  const first = await childRef();
  const second = await childRef();
  expect(second).not.toBe(first);
  await expect(operate({ command: "act", actions: [{ kind: "click", ref: first }] }, signal))
    .resolves.toMatchObject({ ok: false, completed: 0, error: expect.stringContaining("Stale element ref") });
  const stale = await childRef();
  childLoader = "child-2";
  await expect(operate({ command: "act", actions: [{ kind: "click", ref: stale }] }, signal))
    .resolves.toMatchObject({ ok: false, completed: 0, error: expect.stringContaining("Stale element ref") });
  const ref = await childRef();
  await expect(operate({ command: "act", actions: [{ kind: "type", ref, text: "A" }, { kind: "type", ref, text: "fixture ✓" }] }, signal))
    .resolves.toMatchObject({ ok: true, completed: 2 });
  expect(calls).toContainEqual(expect.objectContaining({ method: "DOM.resolveNode", sessionId: "child-session" }));
  expect(calls).toContainEqual(expect.objectContaining({ method: "Input.dispatchKeyEvent", params: expect.objectContaining({ type: "keyDown", key: "A" }) }));
  expect(calls).toContainEqual(expect.objectContaining({ method: "Input.insertText", params: { text: "fixture ✓" } }));
});

test.for(["fixture.txt", "report.pdf", "interrupted.zip"])("tracks Chromium download %s through publication or cleanup", async (name, { onTestFinished }) => {
  const directory = await mkdtemp(join(tmpdir(), "ownbot-browser-"));
  onTestFinished(() => rm(directory, { force: true, recursive: true }));
  let stage = "";
  const received: string[] = [];
  const guid = "11111111-1111-4111-8111-111111111111";
  const foreign = "22222222-2222-4222-8222-222222222222";
  const bytes = name.endsWith(".pdf") ? "%PDF-1.4\nFixture" : "fixture bytes";
  const interrupted = name === "interrupted.zip";
  const { operate, calls } = script(({ method, params }, event) => {
    switch (method) {
      case "Target.getTargets": return { targetInfos: [{ targetId: "main", type: "page" }] };
      case "Target.attachToTarget": return { sessionId: "main" };
      case "Page.getFrameTree": return { frameTree: { frame: { id: "main", loaderId: "initial", url } } };
      case "Page.createIsolatedWorld": return { executionContextId: 1 };
      case "Runtime.evaluate": return { result: { value: String(params.expression).includes("ownbotFillValues")
        ? { text: "fixture" } : { visible: true, focused: true, readyState: "complete", url, title: "Fixture" } } };
      case "Accessibility.getFullAXTree": return { nodes: [] };
      case "Browser.setDownloadBehavior": if (params.behavior === "allowAndName") stage = String(params.downloadPath); return {};
      case "Page.navigate":
        if (stage) {
          event("Browser.downloadWillBegin", { frameId: "unrelated-tab", guid: foreign, suggestedFilename: "outside.txt" });
          event("Browser.downloadWillBegin", { frameId: "main", guid, suggestedFilename: name });
          writeFileSync(join(stage, interrupted ? `${guid}.crdownload` : guid), bytes);
          event("Browser.downloadProgress", { guid, state: interrupted ? "canceled" : "completed", receivedBytes: bytes.length });
        }
        return { isDownload: true, errorText: "net::ERR_ABORTED" };
      default: return {};
    }
  }, directory);
  const result = await operate({ command: "navigate", url: `${url}${name}` }, AbortSignal.timeout(5_000), {
    upload: async () => { throw new Error("Unexpected upload"); },
    download: async (source, filename) => { received.push(readFileSync(source, "utf8")); return filename; },
  });
  expect(DesktopResultSchema.parse(result)).toMatchObject({ ok: true, downloads: [interrupted
    ? { error: "interrupted" } : { path: name, size: bytes.length }] });
  expect(received).toEqual(interrupted ? [] : [bytes]);
  expect(await readdir(directory)).toEqual([]);
  expect(calls).toContainEqual(expect.objectContaining({ method: "Browser.cancelDownload", params: { guid: foreign } }));
  expect(calls.filter(({ method }) => method === "Browser.setDownloadBehavior").at(-1)?.params.behavior).toBe("deny");
});

test.for([false, true])("stages a workspace upload and cleans up incomplete copies (interrupted=%s)", async (interrupted, { onTestFinished }) => {
  const directory = await mkdtemp(join(tmpdir(), "ownbot-upload-"));
  onTestFinished(() => rm(directory, { force: true, recursive: true }));
  const fixture = join(directory, "fixture.txt");
  writeFileSync(fixture, "upload fixture");
  let attached = "";
  const { operate, cdp } = script(({ method, params }) => {
    switch (method) {
      case "Target.getTargets": return { targetInfos: [{ targetId: "main", type: "page" }] };
      case "Target.attachToTarget": return { sessionId: "main" };
      case "Page.getFrameTree": return { frameTree: { frame: { id: "main", loaderId: "initial", url } } };
      case "Page.createIsolatedWorld": return { executionContextId: 1 };
      case "Runtime.evaluate": return { result: { value: String(params.expression).includes("ownbotFillValues")
        ? { text: "fixture" } : { visible: true, focused: true, readyState: "complete", url, title: "Fixture" } } };
      case "Accessibility.getFullAXTree": return { nodes: [control(1, "Choose File")] };
      case "DOM.resolveNode": return { object: { objectId: "input" } };
      case "Runtime.callFunctionOn": return { result: { value: "done" } };
      case "DOM.setFileInputFiles":
        expect(params.objectId).toBe("input");
        attached = (params.files as string[])[0]!;
        expect(readFileSync(attached, "utf8")).toBe("upload fixture");
        return {};
      default: return {};
    }
  }, directory);
  const signal = AbortSignal.timeout(5_000);
  await operate({ command: "snapshot" }, signal);
  const result = await operate({ command: "act", actions: [{ kind: "upload", ref: "e1", paths: ["fixture.txt"] }] }, signal, {
    async upload(index, file, target) {
      expect([index, file]).toEqual([0, 0]);
      if (interrupted) {
        writeFileSync(target, "partial");
        throw new Error("Fixture connection closed");
      }
      await copyFile(fixture, target);
    },
    download: async () => { throw new Error("Unexpected download"); },
  });
  if (interrupted) {
    expect(result).toMatchObject({ ok: false, completed: 0, uncertain: false });
    expect(attached).toBe("");
  } else {
    expect(result).toMatchObject({ ok: true, completed: 1 });
    expect(attached).not.toBe(fixture);
    expect(readFileSync(attached, "utf8")).toBe("upload fixture");
  }
  cdp.disconnect();
  expect(await readdir(directory)).toEqual(["fixture.txt"]);
});

test("opens or focuses the managed browser without accepting a launcher or arguments", async () => {
  let opened = false;
  const { operate, calls } = script(({ method }) => {
    if (method === "Target.getTargets") return { targetInfos: opened ? [{ targetId: "browser-tab", type: "page" }] : [] };
    if (method === "Target.createTarget") { opened = true; return { targetId: "browser-tab" }; }
    if (method === "Target.attachToTarget") return { sessionId: "tab" };
    if (method === "Page.getFrameTree") return { frameTree: { frame: { id: "frame", loaderId: "loader", url } } };
    if (method === "Runtime.evaluate") return { result: { value: { visible: true, focused: true } } };
    if (method === "Browser.getWindowForTarget") return { windowId: 1, bounds: { windowState: "minimized" } };
    return {};
  });
  const command = (app: string, extra = {}) => DesktopOperationSchema.safeParse({
    command: "actions", actions: [{ kind: "open_app", app, ...extra }],
  });
  for (const app of ["terminal", "/usr/bin/chromium", "browser --incognito"]) expect(command(app).success).toBe(false);
  expect(command("browser", { args: ["--incognito"] }).success).toBe(false);
  expect(calls).toEqual([]);
  const launch = command("browser");
  expect(launch.success).toBe(true);
  if (!launch.success) throw new Error("Browser app rejected");
  const signal = AbortSignal.timeout(4_000);
  expect(await operate(launch.data, signal)).toEqual({ ok: true });
  expect(await operate(launch.data, signal)).toEqual({ ok: true });
  expect(calls.filter(({ method }) => method === "Target.createTarget")).toMatchObject([{ params: { url: "about:blank", newWindow: true } }]);
  expect(calls.filter(({ method }) => method === "Target.activateTarget")).toMatchObject([
    { params: { targetId: "browser-tab" } }, { params: { targetId: "browser-tab" } },
  ]);
  expect(calls).toContainEqual(expect.objectContaining({ method: "Browser.setWindowBounds", params: { windowId: 1, bounds: { windowState: "normal" } } }));
});

test("opens catalog apps and stages a private document before launching its viewer", async ({ onTestFinished }) => {
  const directory = await mkdtemp(join(tmpdir(), "ownbot-open-app-"));
  onTestFinished(() => rm(directory, { recursive: true, force: true }));
  const launches: [string, string | undefined][] = [];
  const operate = createDesktopOperations(() => { throw new Error("Unexpected browser launch"); }, "test-key",
    directory, directory, async (app, document) => {
      launches.push([app, document]);
      if (document) {
        expect(readFileSync(document, "utf8")).toBe("sample document");
        expect((await stat(document)).mode & 0o777).toBe(0o400);
      }
    });
  const signal = AbortSignal.timeout(4_000);
  const body = DesktopOperationSchema.parse({ command: "actions", actions: [
    { kind: "open_app", app: "editor" },
    { kind: "open_app", app: "writer", path: "/workspace/Report with spaces.DOCX" },
    { kind: "open_app", app: "editor" },
    { kind: "open_app", app: "calc" },
    { kind: "open_app", app: "impress" },
  ] });
  const workspace = {
    async upload(index: number, file: number, destination: string) {
      expect([index, file]).toEqual([1, 0]);
      await writeFile(destination, "sample document");
    },
    async download() { throw new Error("Unexpected workspace write"); },
  };
  expect(await operate(body, signal, workspace)).toEqual({ ok: true });
  expect(launches).toEqual([
    ["editor", undefined], ["writer", expect.stringMatching(/view-[^/]+\/document\.docx$/)],
    ["editor", undefined], ["calc", undefined], ["impress", undefined],
  ]);
  for (const [app, path] of [["files", "/workspace/file.docx"], ["browser", "document.docx"],
    ["writer", "/etc/passwd"], ["calc", "../outside.xlsx"]]) {
    expect(DesktopOperationSchema.safeParse({ command: "actions", actions: [{ kind: "open_app", app, path }] }).success).toBe(false);
  }
});

function browser() {
  let tabs: { targetId: string; type: string; url: string; title: string; openerId?: string }[] = [
    { targetId: "main", type: "page", url, title: "Fixture" },
  ];
  const state = {
    front: "main", loader: "document", text: "Before action", masked: [] as string[],
    nodes: [control(1, "Submit")], actions: 0, newTabs: 0, humanTab: false, outcome: "done",
  };
  const { calls, operate } = script(({ method, params, sessionId }, event) => {
    const tab = tabs.find(({ targetId }) => targetId === sessionId);
    switch (method) {
      case "Target.getTargets": return { targetInfos: tabs };
      case "Target.attachToTarget": return { sessionId: params.targetId };
      case "Target.activateTarget": state.front = String(params.targetId); return {};
      case "Target.closeTarget":
        tabs = tabs.filter(({ targetId }) => targetId !== params.targetId);
        return { success: true };
      case "Page.getFrameTree": return { frameTree: { frame: { id: "frame", loaderId: state.loader, url: tab?.url } } };
      case "Page.createIsolatedWorld": return { executionContextId: 1 };
      case "Runtime.evaluate": {
        const fields = state.masked.map((value, index) => ({
          value, type: index === 0 ? "password" : "text", security: index === 2 ? "disc" : "none",
        }));
        return { result: { value: runInNewContext(String(params.expression), {
          document: {
            visibilityState: state.front === sessionId ? "visible" : "hidden", hasFocus: () => state.front === sessionId,
            readyState: "complete", title: tab?.title, querySelectorAll: () => fields,
            body: { innerText: sessionId === "main" ? state.text : "Popup content" },
          },
          location: { href: tab?.url }, performance: { timeOrigin: 1 },
          ownbotFilled: new WeakSet(fields.slice(1, 2)),
          getComputedStyle: (field: typeof fields[number]) => ({ webkitTextSecurity: field.security }),
        }) } };
      }
      case "Accessibility.getFullAXTree": return { nodes: state.nodes };
      case "DOM.resolveNode": return { object: { objectId: String(params.backendNodeId) } };
      case "Runtime.callFunctionOn": {
        if (!params.arguments) return { result: { value: params.objectId !== "5" } };
        if (state.outcome !== "done") return { result: { value: state.outcome } };
        state.actions += 1;
        state.text = "After action";
        for (let n = 1; n <= state.newTabs; n += 1) {
          const targetId = `popup-${n}`;
          const popupUrl = `${url}${targetId}`;
          event("Page.windowOpen", { url: popupUrl, userGesture: false }, sessionId);
          tabs.push({ targetId, openerId: sessionId, type: "page", url: popupUrl, title: "Popup" });
          state.front = targetId;
        }
        if (state.humanTab) tabs.push({ targetId: "human", type: "page", url, title: "Owner's tab" });
        return { result: { value: "done" } };
      }
      default: return {};
    }
  });
  let ref = "e1";
  const takeSnapshot = async (query?: string) => {
    const result = await operate({ command: "snapshot", query }, AbortSignal.timeout(5_000));
    if ("elements" in result && result.elements[0]) ref = result.elements[0].ref;
    return result;
  };
  const click = () => operate({ command: "act", actions: [{ kind: "click", ref }] }, AbortSignal.timeout(5_000));
  return {
    state, calls, takeSnapshot, click,
    closeAll: () => { tabs = []; },
    showBlank: () => { tabs[0]!.url = "about:blank"; },
  };
}

test("budgets page text and controls, masks protected values, and finds controls by query", async () => {
  const { state, takeSnapshot } = browser();
  state.masked = ["password-secret", "filled-value", "css-hidden"];
  state.text = `Shown ${state.masked.join(" ")} ${"界\n".repeat(10_000)}`;
  state.nodes = [
    ...state.masked.map((value, index) => control(index + 1, `Protected field ${index + 1}`, value)),
    control(4, "Public field", "ordinary"),
    control(5, "Closed shadow field", "closed-shadow-secret"),
    ...Array.from({ length: 96 }, (_, index) => control(index + 6, `Control ${index + 6}`)),
    control(102, "Find this rare control"),
  ];
  const result = DesktopResultSchema.parse(await takeSnapshot());
  expect(result).toMatchObject({ ok: true, tree: expect.stringContaining("[page text: showing first") });
  expect(result).toMatchObject({ tree: expect.stringContaining("Snapshot with a query to find the rest.") });
  if (!("elements" in result)) throw new Error("Missing snapshot elements");
  expect(result.elements.length).toBeLessThanOrEqual(80);
  expect(result.elements.slice(0, 3).every((element) => !("value" in element))).toBe(true);
  expect(result.elements[3]).toMatchObject({ value: "ordinary" });
  expect(result.elements[4]).not.toHaveProperty("value");
  const json = JSON.stringify(result);
  expect(Buffer.byteLength(json)).toBeLessThan(DESKTOP_RESPONSE_LIMIT);
  for (const value of state.masked) expect(json).not.toContain(value);
  expect(json).not.toContain("closed-shadow-secret");
  expect(await takeSnapshot("rare control")).toMatchObject({
    tree: expect.stringContaining('[controls matching "rare control"]'),
    elements: [{ ref: expect.stringMatching(/^e\d+$/), name: "Find this rare control", role: "button" }],
  });
});

test("returns a bounded snapshot and finds controls at the end of a large AX reply", async () => {
  const { state, takeSnapshot } = browser();
  state.text = "Long article paragraph. ".repeat(10_000);
  state.nodes = [
    ...Array.from({ length: 24_000 }, (_, index) => ({
      ...control(index + 100, "Article text ".repeat(24)),
      role: { value: "StaticText" },
    })),
    control(1, "Read the final section"),
  ];
  expect(Buffer.byteLength(JSON.stringify({ nodes: state.nodes }))).toBeGreaterThan(8 * 1024 * 1024);

  const result = DesktopResultSchema.parse(await takeSnapshot());
  expect(result).toMatchObject({
    ok: true, tree: expect.stringContaining("[page text: showing first"),
    elements: [{ ref: "e1", name: "Read the final section", role: "button" }],
  });
  expect(Buffer.byteLength(JSON.stringify(result))).toBeLessThan(DESKTOP_RESPONSE_LIMIT);
  await expect(takeSnapshot("final section")).resolves.toMatchObject({
    ok: true, tree: expect.stringContaining('[controls matching "final section"]'),
    elements: [{ ref: "e2", name: "Read the final section", role: "button" }],
  });
});

test("returns the page and fresh refs after acting", async () => {
  const { state, takeSnapshot, click } = browser();
  await takeSnapshot();
  expect(DesktopResultSchema.parse(await click())).toMatchObject({
    ok: true, completed: 1, url, title: "Fixture", tree: expect.stringContaining("After action"),
    elements: [{ ref: "e2", name: "Submit", role: "button" }],
  });
  expect(state.actions).toBe(1);
});

test("does not reuse a previous snapshot's element reference when the same document gains a new control", async () => {
  const { state, takeSnapshot } = browser();
  const before = await takeSnapshot();
  state.nodes = [control(42, "Another control")];
  const after = await takeSnapshot();
  if (!("elements" in before) || !("elements" in after)) throw new Error("Missing snapshot elements");
  expect(after.elements[0]?.ref).not.toBe(before.elements[0]?.ref);
});

test("refuses stale refs and disabled controls before touching the page", async () => {
  const { state, takeSnapshot, click } = browser();
  await takeSnapshot();
  state.loader = "next-document";
  expect(await click()).toMatchObject({
    ok: false, completed: 0, uncertain: false, url, title: "Fixture",
    error: expect.stringContaining("Stale element ref: the page has changed"),
  });
  await takeSnapshot();
  state.outcome = "disabled";
  expect(await click()).toMatchObject({
    ok: false, completed: 0, uncertain: false, error: expect.stringContaining("That control is disabled"),
  });
  expect(state.actions).toBe(0);
});

test("closes a popup flood, restores the original tab, and preserves the owner's tab", async () => {
  const { state, calls, takeSnapshot, click } = browser();
  await takeSnapshot();
  state.newTabs = 4;
  state.humanTab = true;
  expect(await click()).toMatchObject({
    ok: true, completed: 1, url, note: "The page opened 4 tabs at once, more than 3, so they were closed.",
  });
  expect(calls.filter(({ method }) => method === "Target.closeTarget").map(({ params }) => params.targetId))
    .toEqual(["popup-1", "popup-2", "popup-3", "popup-4"]);
  expect(calls.find(({ method }) => method === "Target.activateTarget")?.params.targetId).toBe("main");
});

test("follows a new foreground tab and notes that the original remains open", async () => {
  const { state, takeSnapshot, click } = browser();
  await takeSnapshot();
  state.newTabs = 1;
  expect(await click()).toMatchObject({
    ok: true, completed: 1, url: `${url}popup-1`, title: "Popup", tree: expect.stringContaining("Popup content"),
    note: expect.stringContaining("A new tab opened, and page tools now read it"),
  });
  state.front = "main";
  expect(await takeSnapshot()).toMatchObject({ ok: true, url, title: "Fixture" });
});

test("returns a message for Chromium internal pages", async () => {
  const { calls, showBlank, takeSnapshot } = browser();
  showBlank();
  expect(await takeSnapshot()).toMatchObject({
    ok: true, url: "about:blank", tree: expect.stringContaining("The browser is showing one of its own pages"), elements: [],
  });
  expect(calls.some(({ method }) => method === "Accessibility.getFullAXTree")).toBe(false);
});

test("returns desktop fallback when no browser tab is open", async () => {
  const { closeAll, takeSnapshot } = browser();
  closeAll();
  expect(await takeSnapshot()).toEqual({
    error: "unavailable", message: "No browser tab is open. Use desktop tools to open one.", fallback: "computer_act",
  });
});

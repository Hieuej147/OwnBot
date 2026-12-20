// Adapted from Rakazo (packages/adapters/src/browser/page-browser-session.ts), Apache-2.0. Modified by OwnBot contributors.
import { execFile } from "node:child_process";
import { existsSync, mkdirSync, mkdtempSync, rmSync, writeFileSync } from "node:fs";
import { chmod, mkdtemp, rm } from "node:fs/promises";
import { basename, extname, join } from "node:path";
import type { Readable, Writable } from "node:stream";
import { promisify } from "node:util";
import { setTimeout as delay } from "node:timers/promises";
import { DESKTOP_PAGE_MAX_CONTROLS, DESKTOP_RESPONSE_LIMIT, workspaceUploadPath } from "../../../packages/contracts/src/sandbox-desktop.ts";
import type { DesktopOperation, DesktopResult, WebsiteLoginFill } from "../../../packages/contracts/src/sandbox-desktop.ts";
import { openDesktopFill } from "../../../packages/contracts/src/sandbox-desktop.node.ts";
import { trackBrowserDownloads, type BrowserResult } from "./browser-downloads.ts";
import type { BrowserWorkspace } from "./browser-workspace.ts";

const run = promisify(execFile);

/** Chromium owns the far ends of these anonymous descriptors. No debugging socket is published. */
export function createCdp(input: Writable, output: Readable) {
  const disconnected = new AbortController();
  const fragments: Buffer[] = [];
  const disconnect = () => {
    if (disconnected.signal.aborted) return;
    fragments.length = 0;
    disconnected.abort(new Error("Browser connection closed"));
    input.destroy();
    output.destroy();
  };
  let id = 0;
  const pending = new Map<number, (reply: { result?: unknown; error?: unknown }) => void>();
  let handleEvent: ((event: { method: string; sessionId?: string; params: unknown }) => void) | undefined;
  const subscribers = new Set<NonNullable<typeof handleEvent>>();
  input.on("error", disconnect);
  output.on("error", disconnect);
  input.once("close", disconnect);
  output.once("close", disconnect);
  output.once("end", disconnect);
  output.on("data", (chunk: Buffer) => {
    // Previously buffered bytes contain no NUL. Scan each new byte once and decode complete messages.
    let offset = 0;
    while (offset < chunk.length && !disconnected.signal.aborted) {
      const end = chunk.indexOf(0, offset);
      if (end === -1) {
        fragments.push(chunk.subarray(offset));
        return;
      }
      let message = chunk.subarray(offset, end);
      offset = end + 1;
      if (fragments.length) {
        if (message.length) fragments.push(message);
        message = Buffer.concat(fragments);
        fragments.length = 0;
      }
      let reply;
      try { reply = JSON.parse(message.toString("utf8")); }
      catch { return disconnect(); }
      if (!reply || typeof reply !== "object") return disconnect();
      if (typeof reply.id === "number") pending.get(reply.id)?.(reply);
      else if (typeof reply.method === "string") {
        handleEvent?.(reply);
        for (const subscriber of subscribers) subscriber(reply);
      }
    }
  });
  return {
    signal: disconnected.signal,
    disconnect,
    onEvent(handler: typeof handleEvent) { handleEvent = handler; },
    subscribe(handler: NonNullable<typeof handleEvent>) {
      subscribers.add(handler);
      return () => { subscribers.delete(handler); };
    },
    async call<T = unknown>(method: string, params: Record<string, unknown> = {}, sessionId?: string, signal = AbortSignal.timeout(5_000)): Promise<T> {
      signal = AbortSignal.any([signal, disconnected.signal]);
      signal.throwIfAborted();
      const requestId = ++id;
      return new Promise((resolve, reject) => {
        const finish = () => {
          pending.delete(requestId);
          signal.removeEventListener("abort", abort);
        };
        const abort = () => { finish(); reject(signal.reason); };
        signal.addEventListener("abort", abort, { once: true });
        pending.set(requestId, (reply) => {
          finish();
          if (reply.error) reject(new Error("Browser operation refused"));
          else resolve(reply.result as T);
        });
        input.write(`${JSON.stringify({ id: requestId, method, params, sessionId })}\0`);
      });
    },
  };
}

type Cdp = ReturnType<typeof createCdp>;
type Frame = { id: string; loaderId: string; url: string };
type FrameTree = { frame: Frame; childFrames?: FrameTree[] };
type AxNode = { ignored?: boolean; role?: { value?: string }; name?: { value?: string }; value?: { value?: unknown }; backendDOMNodeId?: number };
type Action = Extract<DesktopOperation, { command: "act" }>["actions"][number];
type ElementAction = Exclude<Action, { kind: "fill_secret" | "upload" }> | ({ kind: "fill_secret" } & WebsiteLoginFill) |
  { kind: "upload"; count: number };
const LOGIN_USED = "/var/lib/ownbot-desktop/website-login-used";

const interactiveRoles = new Set(["button", "checkbox", "combobox", "link", "menuitem", "option", "radio", "searchbox", "switch", "tab", "textbox", "FileUpload"]);
const sensitiveField = `function (field) {
  const secret = /password|passphrase|passcode|one[-_ ]?time|otp|pin[-_ ]?code|verification[-_ ]?code|security[-_ ]?code|secret|token|cc-/i;
  const masking = getComputedStyle(field).webkitTextSecurity;
  return field.type === 'password' || (masking && masking !== 'none') ||
    ['autocomplete', 'name', 'id', 'aria-label', 'placeholder'].some(name => secret.test(field.getAttribute(name) ?? ''));
}`;

// This declaration runs inside an isolated world. Its only caller supplies a snapshot element and
// typed data. Page scripts cannot replace its DOM prototypes with executable objects.
const changeElement = `function (action) {
  if (!this.isConnected || this.ownerDocument !== document) return "stale";
  if (!/^https?:$/.test(location.protocol) || !this.getClientRects().length) return "refused";
  if (this.matches(':disabled,[aria-disabled="true"]')) return "disabled";
  if (action.kind === 'click') {
    HTMLElement.prototype.click.call(this);
    return "done";
  }
  if (action.kind === 'upload') {
    return this instanceof HTMLInputElement && this.type === 'file' && !this.webkitdirectory &&
      (this.multiple || action.count === 1) ? 'done' : 'refused';
  }
  if (this.readOnly) return "refused";
  if (action.kind === 'fill_secret' && (
      !isSecureContext || location.origin !== action.origin || !(this instanceof HTMLInputElement) ||
      !(action.hidden ? this.type === 'password' : ['text', 'email', 'tel'].includes(this.type))
  )) return "refused";
  if (action.kind === 'type') {
    const editable = (this instanceof HTMLInputElement && ['text', 'search', 'email', 'tel', 'url', 'number'].includes(this.type)) ||
      this instanceof HTMLTextAreaElement || this.isContentEditable;
    if (!editable || (${sensitiveField})(this)) return 'refused';
    this.focus();
    return this.matches(':focus') && document.hasFocus() ? 'done' : 'refused';
  }
  let prototype;
  if (this instanceof HTMLTextAreaElement) prototype = HTMLTextAreaElement.prototype;
  if (this instanceof HTMLInputElement && ['text', 'search', 'email', 'tel', 'url', 'number', 'password'].includes(this.type)) {
    prototype = HTMLInputElement.prototype;
  }
  if (!prototype) return "refused";
  const value = action.kind === 'fill_secret' ? action.value : action.text;
  (globalThis.ownbotFilled ??= new WeakSet()).add(this);
  const values = globalThis.ownbotFillValues ??= new Set();
  if (values.size >= 256) globalThis.ownbotFillOverflow = true;
  else values.add(value);
  Object.getOwnPropertyDescriptor(prototype, 'value').set.call(this, value);
  this.dispatchEvent(new Event('input', { bubbles: true, composed: true }));
  this.dispatchEvent(new Event('change', { bubbles: true }));
  return "done";
}`;

const focusedSecretField = `function (origin) {
  if (!isSecureContext || location.protocol !== 'https:' || location.origin !== origin ||
      !document.hasFocus() || document.visibilityState !== 'visible') return null;
  let field = document.activeElement;
  while (field?.shadowRoot?.activeElement) field = field.shadowRoot.activeElement;
  if (!(field instanceof HTMLInputElement) || !field.isConnected || !field.getClientRects().length ||
      field.readOnly || field.matches(':disabled,[aria-disabled="true"]')) return null;
  const secret = /password|passphrase|passcode|one[-_ ]?time|otp|pin[-_ ]?code|verification[-_ ]?code|security[-_ ]?code|secret|token/i;
  if (field.type !== 'password' && (!['text', 'tel', 'number'].includes(field.type) ||
      !['autocomplete', 'name', 'id', 'aria-label', 'placeholder'].some(name => secret.test(field.getAttribute(name) ?? '')))) return null;
  return field;
}`;
const fillFocusedSecret = `function (value, origin) {
  if (this !== (${focusedSecretField})(origin)) return false;
  (globalThis.ownbotFilled ??= new WeakSet()).add(this);
  const values = globalThis.ownbotFillValues ??= new Set();
  if (values.size >= 256) globalThis.ownbotFillOverflow = true;
  else values.add(value);
  Object.getOwnPropertyDescriptor(HTMLInputElement.prototype, 'value').set.call(this, value);
  this.dispatchEvent(new Event('input', { bubbles: true, composed: true }));
  this.dispatchEvent(new Event('change', { bubbles: true }));
  return true;
}`;

function webHost(raw: string): string | undefined {
  if (!URL.canParse(raw)) return undefined;
  const url = new URL(raw);
  if (!["http:", "https:"].includes(url.protocol) || url.username || url.password || url.port) return undefined;
  return url.hostname.replace(/\.$/, "");
}

// Page browser timing and output budgets follow desktop/ownbot-page-browser.
const TREE_BUDGET = 10_000;
const CONTROLS_BUDGET = 5_500;
const MIN_TEXT = 1_500;
const SETTLE_SECONDS = 3;
const ACTION_WAIT_SECONDS = 2;
const QUIET_SECONDS = 0.15;
const NAVIGATE_SECONDS = 15;
const NAVIGATE_SNAPSHOT_BY = 12;
const MAX_NEW_TABS = 3;
const MAX_OPENED_TABS = 8;
const NO_ANSWER = "The page did not answer in time.";
const STALE_REF = "Stale element ref: the page has changed since that snapshot. Use a ref from the page below.";
const DISABLED = "That control is disabled, so nothing happened. Pick another control from this snapshot.";
const NO_TAB = "No browser tab is open. Use desktop tools to open one.";
const INTERNAL_PAGE = "The browser is showing one of its own pages, which the page tools cannot read. Open a site with browser_navigate.";
const NAVIGATION_UNSETTLED = "Navigation did not settle; inspect the screen before continuing";
const ACTION_REFUSED = "That control cannot take this action. Take a snapshot to choose another control.";
const PER_COMMAND_MS = 2_000;
const MAX_PAGE_TEXT = 256 * 1024;

type Target = { targetId: string; openerId?: string; url?: string; type: string; subtype?: string };
type PageState = { visible: boolean; focused: boolean; readyState: string; timeOrigin: number; title: string; url: string };
type PageContent = { text: string; masked?: string[]; suppress?: boolean };
type Call = <T = unknown>(method: string, params?: Record<string, unknown>, signal?: AbortSignal) => Promise<T>;
type RequestState = { site: string; loaderId: string; since: number };
type Page = { targetId: string; sessionId: string; parentSession?: string; call: Call; requests: Map<string, RequestState>; activity: Map<string, number> };
type FrameTarget = { page: Page; frame: Frame };
type Element = { ref: string; role: string; name: string; value?: string; frameOrigin?: string };
type ElementRef = FrameTarget & { id: number };
type Control = { target: ElementRef; element: Element; line: string; index: number };
type FrameControls = { target: FrameTarget; nodes: AxNode[]; readable: Set<number>; origin?: string };
type BrowserOperation = Extract<DesktopOperation, { command: "navigate" | "snapshot" | "act" }>;

const statusExpression = `({
  visible: document.visibilityState === "visible", focused: document.hasFocus(),
  readyState: document.readyState, timeOrigin: performance.timeOrigin,
  title: document.title.slice(0, 16384), url: location.href.slice(0, 16384)
})`;

const contentExpression = (includeText: boolean) => `(() => {
  const masked = new Set(globalThis.ownbotFillValues || []);
  const roots = [document];
  for (const root of roots) {
    for (const element of root.querySelectorAll("*")) {
      if (element.shadowRoot) roots.push(element.shadowRoot);
      if (typeof element.value !== "string" || !element.value) continue;
      const security = getComputedStyle(element).webkitTextSecurity;
      if (element.type === "password" || globalThis.ownbotFilled?.has(element) ||
          (security && security !== "none")) masked.add(element.value);
    }
  }
  let size = 0;
  for (const value of masked) size += value.length;
  if (size > 65536 || masked.size > 256 || globalThis.ownbotFillOverflow) return { text: "", suppress: true };
  return { text: ${includeText ? '(document.body?.innerText || "").slice(0, ' + MAX_PAGE_TEXT + ')' : '""'}, masked: [...masked] };
})()`;

function withDeadline(signal: AbortSignal, milliseconds: number) {
  return AbortSignal.any([signal, AbortSignal.timeout(Math.max(0, Math.ceil(milliseconds)))]);
}

function sameSite(url: string) {
  return URL.canParse(url) ? new URL(url).hostname.split(".").slice(-2).join(".") : "";
}

function frameTree(page: Page, signal: AbortSignal) {
  return page.call<{ frameTree: FrameTree }>("Page.getFrameTree", {}, signal).then((result) => result.frameTree);
}

function frame(page: Page, signal: AbortSignal) {
  return frameTree(page, signal).then((tree) => tree.frame);
}

const MAX_FRAMES = 12;
function framesIn(tree: FrameTree) {
  const pending = [tree];
  const frames: Frame[] = [];
  while (pending.length && frames.length < MAX_FRAMES) {
    const { frame, childFrames } = pending.shift()!;
    frames.push(frame);
    if (childFrames) pending.push(...childFrames.slice(0, MAX_FRAMES));
  }
  return frames;
}

async function world(page: Page, current: Frame, signal: AbortSignal) {
  const result = await page.call<{ executionContextId: number }>("Page.createIsolatedWorld", {
    frameId: current.id, worldName: "ownbot",
  }, signal);
  return result.executionContextId;
}

async function evaluate<T>(page: Page, current: Frame, expression: string, signal: AbortSignal): Promise<T> {
  const contextId = await world(page, current, signal);
  const result = await page.call<{ result: { value?: T }; exceptionDetails?: unknown }>("Runtime.evaluate", {
    expression, contextId, returnByValue: true,
  }, signal);
  if (result.exceptionDetails || result.result.value === undefined) throw new Error(NO_ANSWER);
  return result.result.value;
}

const sent = (value: string) => Buffer.byteLength(JSON.stringify(value)) - 2;
function clip(value: string, budget: number) {
  let cut = Math.min(value.length, budget);
  while (cut > 0 && sent(value.slice(0, cut)) > budget) cut = Math.floor(cut * 0.9);
  return value.slice(0, cut);
}

function pageLocation(current: Frame, state: PageState | undefined, safe: (value: string) => string) {
  return { url: clip(safe(state?.url ?? current.url), 2048), title: clip(safe(state?.title ?? ""), 200) };
}

function pageRedactor(content: PageContent, redact: (text: string) => string) {
  if (content.suppress || (content.masked?.length ?? 0) > 256) return () => "";
  const masks = new Set<string>();
  for (const value of content.masked ?? []) {
    if (!value) continue;
    masks.add(value);
    masks.add(encodeURIComponent(Buffer.from(value).toString("utf8")));
    masks.add(new URLSearchParams({ x: value }).toString().slice(2));
  }
  if (!masks.size) return redact;
  const pattern = new RegExp([...masks].sort((a, b) => b.length - a.length)
    .map((value) => value.replace(/[.*+?^${}()|[\]\\]/g, "\\$&")).join("|"), "g");
  return (text: string) => redact(text).replace(pattern, "[redacted]");
}

async function readableValues(page: Page, current: Frame, nodes: AxNode[], safe: (value: string) => string, signal: AbortSignal) {
  const candidates = nodes.filter((node) => {
    const value = node.value?.value;
    return !node.ignored && node.backendDOMNodeId && interactiveRoles.has(node.role?.value ?? "") &&
      typeof value === "string" && value && !/^•+$/.test(value) && safe(value) === value;
  }).slice(0, DESKTOP_PAGE_MAX_CONTROLS);
  if (!candidates.length) return new Set<number>();
  const probe = withDeadline(signal, PER_COMMAND_MS);
  const executionContextId = await world(page, current, probe);
  const objectGroup = "ownbot-snapshot";
  try {
    const inspect = async ({ backendDOMNodeId }: AxNode) => {
      const { object } = await page.call<{ object: { objectId?: string } }>("DOM.resolveNode", {
        backendNodeId: backendDOMNodeId, executionContextId, objectGroup,
      }, probe);
      if (!object.objectId) return undefined;
      // CDP can resolve elements inside closed shadow roots, which the page-wide scan cannot see.
      const { result } = await page.call<{ result: { value?: boolean } }>("Runtime.callFunctionOn", {
        objectId: object.objectId, returnByValue: true,
        functionDeclaration: `function () {
          if (!this.isConnected || this.ownerDocument !== document || this.type === "password" ||
              globalThis.ownbotFilled?.has(this)) return false;
          const security = getComputedStyle(this).webkitTextSecurity;
          return !security || security === "none";
        }`,
      }, probe);
      return result.value === true ? backendDOMNodeId : undefined;
    };
    const readable = await Promise.all(candidates.map((node) => inspect(node).catch(() => undefined)));
    return new Set(readable.filter((id) => id !== undefined));
  } finally {
    await page.call("Runtime.releaseObjectGroup", { objectGroup }, withDeadline(signal, PER_COMMAND_MS)).catch(() => undefined);
  }
}

function renderControls(frames: FrameControls[], safe: (value: string) => string, nextRef: () => string, query?: string) {
  const controls: Control[] = [];
  for (const { target, nodes, readable, origin } of frames) {
    const ids = new Set<number>();
    for (const node of nodes) {
      const role = node.role?.value;
      const id = node.backendDOMNodeId;
      if (node.ignored || !role || !interactiveRoles.has(role) || !id || ids.has(id)) continue;
      ids.add(id);
      const name = clip(safe(node.name?.value ?? ""), 200);
      const raw = node.value?.value;
      const value = typeof raw === "string" && readable.has(id) ? clip(safe(raw), 2000) : "";
      const element = { ref: "", role, name, ...(value ? { value } : {}), ...(origin ? { frameOrigin: origin } : {}) };
      controls.push({ target: { ...target, id }, element, line: "", index: controls.length });
    }
  }
  const words = [...new Set(query?.toLowerCase().match(/[\p{L}\p{N}]+/gu) ?? [])];
  const scores = query ? controls.map((control) => {
    const { role, name, value } = control.element;
    const text = `${role} ${name} ${value ?? ""}`.toLowerCase();
    return words.filter((word) => text.includes(word)).length;
  }) : [];
  const best = scores.reduce((highest, score) => Math.max(highest, score), 0);
  const ranked = query ? controls.filter((_, index) => best > 0 && scores[index] === best) : controls;
  const shown: Control[] = [];
  let lines = 0;
  let entries = 0;
  for (const control of ranked) {
    const { role, name, value, frameOrigin } = control.element;
    const ref = nextRef();
    const element = { ...control.element, ref };
    const line = `- ${role} ${JSON.stringify(clip(name, 100))} [ref=${ref}]${frameOrigin ? ` [frame ${frameOrigin}]` : ""}${value ? `: ${clip(value, 100)}` : ""}`;
    lines += sent(line) + 2;
    entries += Buffer.byteLength(JSON.stringify(element)) + 1;
    if (shown.length === DESKTOP_PAGE_MAX_CONTROLS || lines > (query ? TREE_BUDGET - 500 : CONTROLS_BUDGET) ||
        entries > 8 * 1024) break;
    shown.push({ ...control, element, line });
  }
  shown.sort((a, b) => a.index - b.index);
  return { shown, total: ranked.length };
}

function renderSnapshot(text: string, frames: FrameControls[], safe: (value: string) => string, nextRef: () => string, query?: string) {
  const { shown, total } = renderControls(frames, safe, nextRef, query);
  const listing = shown.map(({ line }) => line).join("\n");
  const elements = shown.map(({ element }) => element);
  const refs = new Map(shown.map(({ target, element }) => [element.ref, target]));
  let tree: string;
  if (query) {
    const label = JSON.stringify(clip(safe(query), 400));
    const notice = !total ? `[no controls match ${label}]` :
      `[controls matching ${label}${shown.length < total ? `: showing ${shown.length} of ${total}` : ""}]`;
    tree = listing ? `${notice}\n${listing}` : notice;
  } else {
    const list = listing || "(no interactive elements)";
    const notice = shown.length < total ? `[controls: showing ${shown.length} of ${total}. Snapshot with a query to find the rest.]\n` : "";
    const body = safe(text).replaceAll("[frame ", "[ frame ");
    const excerpt = clip(body, Math.max(MIN_TEXT, TREE_BUDGET - sent(list) - sent(notice) - 200));
    const cut = excerpt.length < body.length || text.length === MAX_PAGE_TEXT ?
      `[page text: showing first ${excerpt.length} of ${body.length} characters]\n` : "";
    tree = `${notice}${cut}${excerpt}\n${list}`;
  }
  return { tree, elements, refs };
}

function browserOps(cdp: Cdp, key: string, protect: (value: string) => void, redact: (text: string) => string, staging: string, nextRef: () => string) {
  const sessions = new Map<string, Page>();
  const activation = new Map<string, number>();
  const pageOpened = new Set<string>();
  const created = new Map<string, Target>();
  const openedBy = new Map<string, { urls: Set<string>; gesture: boolean }>();
  let discovering = false;
  let observed = 0;
  let snapshot: { sessionId: string; loaderId: string; refs: Map<string, ElementRef> } | undefined;
  let navigation: { sessionId: string; frameId: string; host: string } | undefined;
  const autoAttach = { autoAttach: true, flatten: true, waitForDebuggerOnStart: false, filter: [{ type: "iframe" }, { exclude: true }] };
  const session = (targetId: string, sessionId: string, parentSession?: string): Page => ({
    targetId, sessionId, parentSession, requests: new Map(), activity: new Map(),
    call: (method, params = {}, signal) => cdp.call(method, params, sessionId, signal),
  });
  const uploads = new Map<string, { timer: ReturnType<typeof setTimeout> }>();
  const removeUpload = (path: string) => {
    clearTimeout(uploads.get(path)?.timer);
    uploads.delete(path);
    rmSync(path, { recursive: true, force: true });
  };
  cdp.signal.addEventListener("abort", () => {
    for (const path of uploads.keys()) removeUpload(path);
  }, { once: true });

  cdp.onEvent(({ method, sessionId, params }) => {
    if (method === "Target.targetCreated") {
      const { targetInfo } = params as { targetInfo: Target };
      if (targetInfo.type === "page" && created.size < 512) created.set(targetInfo.targetId, targetInfo);
      return;
    }
    if (method === "Target.detachedFromTarget") {
      const removed = new Set([(params as { sessionId: string }).sessionId]);
      for (const [id, session] of sessions) {
        if (removed.has(id) || (session.parentSession && removed.has(session.parentSession))) {
          sessions.delete(id);
          removed.add(id);
        }
      }
      return;
    }
    const page = sessionId ? sessions.get(sessionId) : undefined;
    if (!page) return;
    if (method === "Target.attachedToTarget") {
      const child = params as { sessionId: string; targetInfo: Target };
      if (child.targetInfo.type !== "iframe" || [...sessions.values()].filter(({ targetId }) => targetId === page.targetId).length >= MAX_FRAMES) {
        void cdp.call("Target.detachFromTarget", { sessionId: child.sessionId }).catch(() => undefined);
        return;
      }
      const nested = session(page.targetId, child.sessionId, page.sessionId);
      sessions.set(nested.sessionId, nested);
      void nested.call("Target.setAutoAttach", autoAttach).catch(() => undefined);
    } else if (method === "Fetch.requestPaused") {
      const { requestId, frameId, request } = params as { requestId: string; frameId?: string; request: { url: string } };
      const host = webHost(request.url);
      const allow = navigation && navigation.sessionId === sessionId && host &&
        ((frameId !== undefined && frameId !== navigation.frameId) || host === navigation.host);
      void page.call(allow ? "Fetch.continueRequest" : "Fetch.failRequest",
        allow ? { requestId } : { requestId, errorReason: "BlockedByClient" }).catch(cdp.disconnect);
    } else if (method === "Page.windowOpen") {
      const { url, userGesture } = params as { url: string; userGesture: boolean };
      const source = openedBy.get(page.targetId) ?? { urls: new Set<string>(), gesture: false };
      source.gesture ||= userGesture;
      if (!userGesture && source.urls.size < 128) source.urls.add(url);
      openedBy.set(page.targetId, source);
    } else if (method === "Network.requestWillBeSent") {
      const { requestId, loaderId, request, type } = params as {
        requestId: string; loaderId: string; request: { url: string }; type?: string;
      };
      if (type === "EventSource" || type === "WebSocket") return;
      const site = sameSite(request.url);
      const since = performance.now();
      if (page.requests.size >= 4096) page.requests.delete(page.requests.keys().next().value!);
      page.requests.set(requestId, { site, loaderId, since });
      markActivity(page, loaderId, site, since);
    } else if (method === "Network.loadingFinished" || method === "Network.loadingFailed") {
      const { requestId } = params as { requestId: string };
      const request = page.requests.get(requestId);
      if (request) markActivity(page, request.loaderId, request.site, performance.now());
      page.requests.delete(requestId);
    }
  });

  const listTabs = async (signal: AbortSignal) => {
    const { targetInfos } = await cdp.call<{ targetInfos: Target[] }>("Target.getTargets", {}, undefined, withDeadline(signal, PER_COMMAND_MS));
    const tabs = targetInfos.filter((target) => target.type === "page" && !target.subtype);
    const present = new Set(tabs.map(({ targetId }) => targetId));
    for (const id of activation.keys()) if (!present.has(id)) activation.delete(id);
    for (const id of pageOpened) if (!present.has(id)) pageOpened.delete(id);
    for (const [id, page] of sessions) if (!present.has(page.targetId)) sessions.delete(id);
    return tabs;
  };

  const attach = async (targetId: string, signal: AbortSignal) => {
    const existing = [...sessions.values()].find((page) => page.targetId === targetId && !page.parentSession);
    if (existing) return existing;
    const { sessionId } = await cdp.call<{ sessionId: string }>("Target.attachToTarget", { targetId, flatten: true }, undefined, signal);
    const page = session(targetId, sessionId);
    sessions.set(sessionId, page);
    try {
      await Promise.all([page.call("Network.enable", {}, signal), page.call("Page.enable", {}, signal),
        page.call("Target.setAutoAttach", autoAttach, signal)]);
      return page;
    } catch (error) {
      sessions.delete(sessionId);
      void cdp.call("Target.detachFromTarget", { sessionId }).catch(() => undefined);
      throw error;
    }
  };

  const status = async (page: Page, signal: AbortSignal) => evaluate<PageState>(page, await frame(page, signal), statusExpression, signal);
  const select = async (tabs: Target[], signal: AbortSignal) => {
    const samples = await Promise.all(tabs.map(async ({ targetId }) => {
      const probe = withDeadline(signal, PER_COMMAND_MS);
      const page = await attach(targetId, probe).catch(() => undefined);
      if (!page) return undefined;
      const state = await status(page, probe).catch(() => undefined);
      return { page, state };
    }));
    const available = samples.flatMap((sample) => sample ?? []);
    const focused = available.filter(({ state }) => state?.visible && state.focused);
    const visible = available.filter(({ state }) => state?.visible);
    const candidates = focused.length ? focused : visible;
    const allProbed = samples.every((sample) => sample?.state);
    if (focused.length === 1 || (visible.length === 1 && allProbed)) {
      const page = candidates[0]!.page;
      activation.set(page.targetId, ++observed);
      return page;
    }
    const fallback = (candidates.length && allProbed ? candidates : available)
      .filter(({ page }) => activation.has(page.targetId))
      .sort((a, b) => activation.get(b.page.targetId)! - activation.get(a.page.targetId)!)[0];
    return fallback?.page ?? (tabs.length === 1 ? available[0]?.page : undefined);
  };

  const activate = async (page: Page, signal: AbortSignal) => {
    await cdp.call("Target.activateTarget", { targetId: page.targetId }, undefined, withDeadline(signal, PER_COMMAND_MS));
    activation.set(page.targetId, ++observed);
  };

  const location = async (page: Page, signal: AbortSignal) => {
    const current = await frame(page, signal);
    const state = await evaluate<PageState>(page, current, statusExpression, signal);
    const content = webHost(current.url) ? await evaluate<PageContent>(page, current, contentExpression(false), signal) : { text: "" };
    return pageLocation(current, state, pageRedactor(content, redact));
  };

  const pageFrames = async (page: Page, signal: AbortSignal, rootTree?: FrameTree) => {
    const own = rootTree ?? await frameTree(page, signal);
    const nested = [...sessions.values()].filter((child) => child.targetId === page.targetId && child.parentSession);
    const trees = await Promise.all(nested.map(async (child) => ({ page: child,
      tree: await frameTree(child, withDeadline(signal, PER_COMMAND_MS)).catch(() => undefined),
    })));
    // A frame switching processes can temporarily appear twice. Prefer its own CDP session.
    const frames = new Map<string, FrameTarget>();
    for (const entry of [{ page, tree: own }, ...trees]) {
      if (!entry.tree) continue;
      for (const current of framesIn(entry.tree)) frames.set(current.id, { page: entry.page, frame: current });
    }
    return [...frames.values()].slice(0, MAX_FRAMES);
  };

  const read = async (page: Page, signal: AbortSignal, loading: boolean, query?: string) => {
    const root = await frameTree(page, signal);
    const current = root.frame;
    if (!webHost(current.url)) {
      snapshot = undefined;
      const state = await evaluate<PageState>(page, current, statusExpression, signal).catch(() => undefined);
      return { ...pageLocation(current, state, redact), tree: INTERNAL_PAGE, elements: [] };
    }
    const state = await evaluate<PageState>(page, current, statusExpression, signal);
    const targets = await pageFrames(page, signal, root);
    const readFrame = async (target: FrameTarget) => {
      const { page: owner, frame: document } = target;
      const deadline = withDeadline(signal, PER_COMMAND_MS);
      const [{ nodes }, content] = await Promise.all([
        owner.call<{ nodes: AxNode[] }>("Accessibility.getFullAXTree", { frameId: document.id }, deadline),
        evaluate<PageContent>(owner, document, contentExpression(document.id === current.id), deadline),
      ]);
      return { target, nodes, content };
    };
    const documents = (await Promise.all(targets.filter(({ frame }) => webHost(frame.url)).map((target) =>
      target.frame.id === current.id ? readFrame(target) : readFrame(target).catch(() => undefined))))
      .filter((entry) => entry !== undefined);
    const content = { text: documents[0]?.content.text ?? "", masked: documents.flatMap(({ content }) => content.masked ?? []),
      suppress: documents.some(({ content }) => content.suppress) };
    const safe = pageRedactor(content, redact);
    const controls = await Promise.all(documents.map(async ({ target, nodes }) => ({
      target, nodes, readable: await readableValues(target.page, target.frame, nodes, safe, signal).catch(() => new Set<number>()),
      origin: target.frame.id === current.id ? undefined : clip(safe(new URL(target.frame.url).origin), 300),
    })));
    const latest = await frame(page, signal);
    if (latest.loaderId !== current.loaderId || latest.id !== current.id) throw new Error(NO_ANSWER);
    const { refs, ...rendered } = renderSnapshot(content.text, controls, safe, nextRef, query);
    snapshot = { sessionId: page.sessionId, loaderId: current.loaderId, refs };
    return { ...pageLocation(current, state, safe), ...rendered, ...(loading ? { loading: true as const } : {}) };
  };

  const finishTabs = async (own: Page, start: Set<string>, signal: AbortSignal) => {
    let tabs = await listTabs(signal);
    let opened = tabs.filter((target) => {
      if (start.has(target.targetId)) return false;
      const original = created.get(target.targetId) ?? target;
      const opener = original.openerId ?? target.openerId;
      const source = opener ? openedBy.get(opener) : undefined;
      // A renderer open without a user gesture and a matching CDP opener identify page-created tabs.
      return source && !source.gesture && source.urls.size > 0 &&
        (!original.url || original.url === "about:blank" || source.urls.has(original.url) || source.urls.has(target.url ?? ""));
    });
    const creationOrder = new Map([...created.keys()].map((id, index) => [id, index]));
    opened.sort((a, b) => (creationOrder.get(a.targetId) ?? 0) - (creationOrder.get(b.targetId) ?? 0));
    for (const target of opened) pageOpened.add(target.targetId);
    const notes: string[] = [];
    const close = async (targets: Target[]) => {
      await Promise.allSettled(targets.map(({ targetId }) =>
        cdp.call("Target.closeTarget", { targetId }, undefined, withDeadline(signal, PER_COMMAND_MS))));
      tabs = await listTabs(signal);
      const remaining = new Set(tabs.map(({ targetId }) => targetId));
      return targets.filter(({ targetId }) => !remaining.has(targetId)).length;
    };
    if (opened.length > MAX_NEW_TABS) {
      const closed = await close(opened);
      if (tabs.some(({ targetId }) => targetId === own.targetId)) await activate(own, signal);
      opened = opened.filter((target) => tabs.some(({ targetId }) => targetId === target.targetId));
      if (closed) notes.push(`The page opened ${closed} tabs at once, more than ${MAX_NEW_TABS}, so they were closed.`);
    }
    const front = await select(tabs, signal);
    if (!front) throw new Error(NO_ANSWER);
    const extra = pageOpened.size - MAX_OPENED_TABS;
    if (extra > 0) {
      // Set iteration tracks creation order when a tab has never been in front.
      const byAge = [...pageOpened].filter((id) => id !== front.targetId)
        .sort((a, b) => (activation.get(a) ?? 0) - (activation.get(b) ?? 0));
      const trim = new Set(byAge.slice(0, extra));
      const count = await close(tabs.filter(({ targetId }) => trim.has(targetId)));
      if (count === 1) notes.push(`Closed the oldest tab a page had opened, to keep at most ${MAX_OPENED_TABS}.`);
      if (count > 1) notes.push(`Closed the ${count} oldest tabs pages had opened, to keep at most ${MAX_OPENED_TABS}.`);
    }
    return { front, opened: opened.filter((target) => tabs.some(({ targetId }) => targetId === target.targetId)), notes };
  };

  const navigate = async (page: Page, url: string, signal: AbortSignal) => {
    const host = webHost(url);
    if (!host) return false;
    await activate(page, signal);
    const before = await status(page, signal);
    navigation = { sessionId: page.sessionId, frameId: (await frame(page, signal)).id, host };
    try {
      await page.call("Fetch.enable", { patterns: [{ urlPattern: "*", resourceType: "Document" }] }, signal);
      const result = await page.call<{ errorText?: string; isDownload?: boolean; loaderId?: string }>("Page.navigate", { url }, signal);
      if (result.isDownload) return "download";
      if (result.errorText) return false;
      for (;;) {
        // Reloads can destroy an execution context between getFrameTree and evaluate.
        const now = await status(page, withDeadline(signal, PER_COMMAND_MS)).catch(() => undefined);
        if (now && (now.readyState === "complete" || now.readyState === "interactive") &&
            (now.timeOrigin !== before.timeOrigin || (!result.loaderId && now.url === new URL(url).href))) return true;
        await delay(50, undefined, { signal });
      }
    } finally {
      navigation = undefined;
      await page.call("Fetch.disable", {}, AbortSignal.timeout(PER_COMMAND_MS)).catch(() => {
        if (sessions.has(page.sessionId)) process.exit(1);
      });
    }
  };

  const setFiles = async (target: Page, objectId: string, action: Extract<Action, { kind: "upload" }>, index: number,
    workspace: BrowserWorkspace, signal: AbortSignal) => {
    if (uploads.size >= 8) return "refused";
    const input = { kind: "upload", count: action.paths.length } as const;
    const check = await applyElement(target, objectId, input, signal);
    if (check !== "done") return check;
    const directory = mkdtempSync(join(staging, "uploads-"));
    try {
      const paths: string[] = [];
      for (const [file, path] of action.paths.entries()) {
        const folder = join(directory, String(file));
        mkdirSync(folder, { mode: 0o700 });
        const name = basename(workspaceUploadPath(path));
        if (!name || name === "." || name === "..") return "refused";
        const destination = join(folder, name);
        await workspace.upload(index, file, destination, signal);
        paths.push(destination);
      }
      const ready = await applyElement(target, objectId, input, signal);
      if (ready !== "done") return ready;
      // Chromium retains the path for later submission. Hold the private copy for a bounded time.
      const timer = setTimeout(() => removeUpload(directory), 5 * 60_000);
      timer.unref();
      uploads.set(directory, { timer });
      await target.call("DOM.setFileInputFiles", { objectId, files: paths }, signal);
      return "done";
    } catch (error) {
      if (uploads.has(directory) || signal.aborted) throw error;
      return "refused";
    } finally {
      if (!uploads.has(directory)) removeUpload(directory);
    }
  };

  const act = async (page: Page, operation: Extract<BrowserOperation, { command: "act" }>, signal: AbortSignal, workspace?: BrowserWorkspace) => {
    const source = snapshot;
    snapshot = undefined;
    const current = await frame(page, signal);
    if (!source || source.sessionId !== page.sessionId || source.loaderId !== current.loaderId || !webHost(current.url)) {
      return { completed: 0, error: STALE_REF };
    }
    const objectGroup = "ownbot-action";
    const usedSessions = new Set<Page>();
    let completed = 0;
    try {
      for (const [index, action] of operation.actions.entries()) {
        const active = await frame(page, signal);
        const target = source.refs.get(action.ref);
        if (active.loaderId !== source.loaderId || !target || !sessions.has(target.page.sessionId)) return { completed, error: STALE_REF };
        const document = (await pageFrames(page, signal)).find(({ frame }) => frame.id === target.frame.id);
        if (document?.page !== target.page || document.frame.loaderId !== target.frame.loaderId || !webHost(document.frame.url)) {
          return { completed, error: STALE_REF };
        }
        const owner = document.page;
        const executionContextId = await world(owner, document.frame, signal);
        usedSessions.add(owner);
        const resolved = await owner.call<{ object: { objectId?: string } }>("DOM.resolveNode", {
          backendNodeId: target.id, executionContextId, objectGroup,
        }, signal).catch(() => undefined);
        const objectId = resolved?.object.objectId;
        if (!objectId) return { completed, error: STALE_REF };
        let outcome;
        if (action.kind === "upload") {
          outcome = workspace ? await setFiles(owner, objectId, action, index, workspace, signal) : "refused";
        } else {
          let input: ElementAction;
          try { input = action.kind === "fill_secret" ? { kind: "fill_secret", ...openDesktopFill(key, action.sealed) } : action; }
          catch { return { completed, error: ACTION_REFUSED }; }
          if (input.kind === "fill_secret") {
            if (new URL(document.frame.url).origin !== input.origin) return { completed, error: ACTION_REFUSED };
            protect(input.value);
          }
          outcome = await applyElement(owner, objectId, input, signal);
          if (outcome === "done" && action.kind === "type") await typeInBrowser(page, owner, objectId, action.text, signal);
        }
        if (outcome !== "done") return { completed, error: outcome === "disabled" ? DISABLED : outcome === "stale" ? STALE_REF : ACTION_REFUSED };
        completed += 1;
      }
      return { completed };
    } catch {
      return { completed, uncertain: true as const };
    } finally {
      await Promise.allSettled([...usedSessions].map((owner) => owner.call("Runtime.releaseObjectGroup", { objectGroup }, AbortSignal.timeout(PER_COMMAND_MS))));
    }
  };

  const operate = async (operation: BrowserOperation, signal: AbortSignal, workspace?: BrowserWorkspace): Promise<BrowserResult> => {
    const started = performance.now();
    let completed = 0;
    const fallback = "computer_act" as const;
    openedBy.clear();
    created.clear();
    try {
      if (!discovering) {
        await cdp.call("Target.setDiscoverTargets", { discover: true }, undefined, withDeadline(signal, PER_COMMAND_MS));
        discovering = true;
      }
      const tabs = await listTabs(signal);
      if (!tabs.length) return { error: "unavailable", message: NO_TAB, fallback };
      const page = await select(tabs, signal);
      if (!page) return { error: "unavailable", message: NO_ANSWER, fallback };
      const start = new Set(tabs.map(({ targetId }) => targetId));
      const execute = async (signal: AbortSignal, expectDownload?: () => void): Promise<BrowserResult> => {
        if (operation.command === "navigate") {
          snapshot = undefined;
          try {
            const outcome = await navigate(page, operation.url, withDeadline(signal, NAVIGATE_SECONDS * 1000 - (performance.now() - started)));
            if (outcome === "download" && expectDownload) {
              expectDownload();
              const landed = await location(page, signal).catch(() => ({ url: "", title: "" }));
              return { ok: true, ...landed };
            }
            if (outcome !== true) {
              return { error: "navigation_refused", fallback };
            }
          } catch {
            return { error: "navigation_refused", message: NAVIGATION_UNSETTLED, fallback };
          }
        }
        if (operation.command === "act") {
          const result = await act(page, operation, signal, workspace);
          completed = result.completed;
          if (result.uncertain) {
            if (!signal.aborted) await finishTabs(page, start, signal).catch(() => undefined);
            return { ok: false, completed, uncertain: true, error: NO_ANSWER, fallback };
          }
          if (result.error) {
            const { front } = await finishTabs(page, start, signal);
            return { ok: false, completed, uncertain: false, error: result.error, ...await location(front, signal) };
          }
        } else {
          snapshot = undefined;
        }

        const settleUntil = performance.now() + (operation.command === "act" ? ACTION_WAIT_SECONDS : SETTLE_SECONDS) * 1000;
        const snapshotBy = operation.command === "navigate" ? started + NAVIGATE_SNAPSHOT_BY * 1000 : Infinity;
        let active = page;
        if (operation.command === "act") active = await select(await listTabs(signal), signal) ?? page;
        let settled = false;
        if (performance.now() < snapshotBy) {
          settled = await settle(active, Math.min(settleUntil, snapshotBy), signal);
        }
        const { front, opened, notes } = await finishTabs(page, start, signal);
        if (front !== active && performance.now() < Math.min(settleUntil, snapshotBy)) {
          settled = await settle(front, Math.min(settleUntil, snapshotBy), signal);
        } else if (front !== active) settled = false;
        let reading;
        if (operation.command === "navigate") {
          const budget = snapshotBy - performance.now();
          reading = (budget > 0 ? await read(front, withDeadline(signal, budget), !settled).catch(() => undefined) : undefined) ??
            await location(front, signal);
        } else {
          reading = await read(front, signal, !settled, operation.command === "snapshot" ? operation.query : undefined);
        }
        const labels = await Promise.all(opened.map(async ({ targetId }) => {
          if (targetId === front.targetId) return { targetId, url: reading.url, title: reading.title };
          const probe = withDeadline(signal, PER_COMMAND_MS);
          const label = await attach(targetId, probe).then((tab) => location(tab, probe)).catch(() => ({ url: "", title: "" }));
          return { targetId, ...label };
        }));
        const note = tabNote(labels, front.targetId, "tree" in reading);
        if (note) notes.push(note);
        const notice = notes.join(" ");
        const result = {
          ok: true as const, ...reading, ...(operation.command === "act" ? { completed } : {}),
          ...(notice ? { note: clip(notice, 4096) } : {}),
        };
        if (Buffer.byteLength(JSON.stringify(result)) >= DESKTOP_RESPONSE_LIMIT) throw new Error(NO_ANSWER);
        return result;
      };
      return workspace && operation.command !== "snapshot"
        ? await trackBrowserDownloads(cdp, new Set((await pageFrames(page, signal)).map(({ frame }) => frame.id)), staging, workspace, redact, signal, execute)
        : await execute(signal);
    } catch {
      snapshot = undefined;
      return operation.command === "act"
        ? { ok: false, completed, uncertain: true, error: NO_ANSWER, fallback }
        : { error: "unavailable", message: NO_ANSWER, fallback };
    }
  };
  return Object.assign(operate, {
    async openBrowser(signal: AbortSignal) {
      const tabs = await listTabs(signal);
      const foreground = tabs.length ? await select(tabs, signal) : undefined;
      const targetId = foreground?.targetId ?? tabs[0]?.targetId ?? (await cdp.call<{ targetId: string }>(
        "Target.createTarget", { url: "about:blank", newWindow: true }, undefined, signal)).targetId;
      const { windowId, bounds } = await cdp.call<{ windowId: number; bounds: { windowState?: string } }>(
        "Browser.getWindowForTarget", { targetId }, undefined, signal);
      if (bounds.windowState === "minimized") {
        await cdp.call("Browser.setWindowBounds", { windowId, bounds: { windowState: "normal" } }, undefined, signal);
      }
      await cdp.call("Target.activateTarget", { targetId }, undefined, signal);
      activation.set(targetId, ++observed);
    },
    async protectedInput(value: string, signal: AbortSignal): Promise<boolean> {
      const page = await select(await listTabs(signal), signal);
      if (!page) return false;
      const current = await frame(page, signal);
      if (!webHost(current.url) || new URL(current.url).protocol !== "https:") return false;
      const executionContextId = await world(page, current, signal);
      const origin = new URL(current.url).origin;
      const objectGroup = "ownbot-teach-input";
      try {
        const probe = await page.call<{ result?: { objectId?: string } }>("Runtime.evaluate", {
          expression: `(${focusedSecretField})(${JSON.stringify(origin)})`, contextId: executionContextId, objectGroup,
        }, signal);
        const objectId = probe.result?.objectId;
        if (!objectId) return false;
        const latest = await frame(page, signal);
        if (latest.id !== current.id || latest.loaderId !== current.loaderId) return false;
        signal.throwIfAborted();
        // Use the same screenshot latch and output redactor as saved website logins.
        protect(value);
        snapshot = undefined;
        const { result } = await page.call<{ result: { value?: boolean } }>("Runtime.callFunctionOn", {
          functionDeclaration: fillFocusedSecret, objectId, returnByValue: true, arguments: [{ value }, { value: origin }],
        }, signal);
        return result?.value === true;
      } finally {
        await page.call("Runtime.releaseObjectGroup", { objectGroup }, AbortSignal.timeout(PER_COMMAND_MS)).catch(() => undefined);
      }
    },
  });
}

function markActivity(page: Page, loaderId: string, site: string, now: number) {
  const key = `${loaderId}:${site}`;
  page.activity.delete(key);
  if (page.activity.size >= 512) page.activity.delete(page.activity.keys().next().value!);
  page.activity.set(key, now);
}

async function settle(page: Page, until: number, parent: AbortSignal) {
  const began = performance.now();
  const signal = withDeadline(parent, until - began);
  try {
    while (performance.now() < until) {
      const current = await frame(page, signal);
      const state = await evaluate<PageState>(page, current, statusExpression, signal).catch(() => undefined);
      const site = sameSite(current.url);
      const now = performance.now();
      const pending = [...page.requests.values()].some((request) => request.site === site &&
        (!request.loaderId || request.loaderId === current.loaderId) && now - request.since < 10_000);
      const lastActivity = Math.max(page.activity.get(`${current.loaderId}:${site}`) ?? 0, page.activity.get(`:${site}`) ?? 0);
      if (state?.readyState === "complete" && !pending && now - Math.max(lastActivity, began) >= QUIET_SECONDS * 1000) return true;
      await delay(50, undefined, { signal });
    }
  } catch {
    parent.throwIfAborted();
    if (!signal.aborted) throw new Error(NO_ANSWER);
  }
  return false;
}

function tabNote(opened: { targetId: string; title: string; url: string }[], front: string, hasSnapshot: boolean) {
  if (!opened.length) return "";
  const named = (target: typeof opened[number]) => `${JSON.stringify(target.title)} at ${clip(target.url, 500)}`;
  const current = opened.find(({ targetId }) => targetId === front);
  const others = opened.filter(({ targetId }) => targetId !== front);
  const listed = others.slice(0, 3).map(named).join("; ") + (others.length > 3 ? `; and ${others.length - 3} more` : "");
  if (!current) return `${opened.length === 1 ? "A new tab" : `${opened.length} new tabs`} opened behind this one: ${listed}.`;
  if (!others.length) return `A new tab opened, and page tools now read it: ${named(current)}; the tab before it is still open.` +
    (hasSnapshot ? "" : " Take a snapshot to read it.");
  return `${opened.length} new tabs opened, and page tools now read the one in front: ${named(current)}; the others are ${listed}; the tabs before them are still open.`;
}

async function applyElement(page: Page, objectId: string, action: ElementAction, signal: AbortSignal) {
  const { result, exceptionDetails } = await page.call<{
    result: { value?: "done" | "disabled" | "stale" | "refused" }; exceptionDetails?: unknown;
  }>("Runtime.callFunctionOn", {
    objectId, functionDeclaration: changeElement, arguments: [{ value: action }], returnByValue: true,
  }, signal);
  if (exceptionDetails || result.value === undefined) throw new Error(NO_ANSWER);
  return result.value;
}

async function typeInBrowser(page: Page, owner: Page, objectId: string, text: string, signal: AbortSignal) {
  if (!text) return;
  // Short printable strings trigger key handlers. IME text insertion handles Unicode and longer input.
  if (!/^[ -~]{1,32}$/.test(text)) {
    await page.call("Input.insertText", { text }, signal);
    return;
  }
  for (const [index, key] of [...text].entries()) {
    if (index > 0) {
      const { result } = await owner.call<{ result: { value?: boolean } }>("Runtime.callFunctionOn", {
        objectId, returnByValue: true,
        functionDeclaration: "function () { return this.isConnected && this.matches(':focus') && document.hasFocus(); }",
      }, signal);
      if (result.value !== true) throw new Error("Browser focus changed while typing");
    }
    await page.call("Input.dispatchKeyEvent", { type: "keyDown", key, text: key, unmodifiedText: key }, signal);
    await page.call("Input.dispatchKeyEvent", { type: "keyUp", key }, signal);
  }
}

type DesktopActions = Extract<DesktopOperation, { command: "actions" }>;
type OpenApp = Extract<DesktopActions["actions"][number], { kind: "open_app" }>;

async function launchDesktopApp(app: OpenApp["app"], document: string | undefined, signal: AbortSignal) {
  await run("/usr/local/bin/ownbot-open-app", document === undefined ? [app] : [app, document], { signal, timeout: 4_000 });
}

async function desktopAct(operation: DesktopActions, signal: AbortSignal, openApp: (action: OpenApp, index: number) => Promise<void>) {
  const held = new Set<string>();
  const x = (...args: string[]) => run("/usr/bin/xdotool", args, { signal, timeout: 4_000 });
  try {
    for (const [index, action] of operation.actions.entries()) {
      if (action.kind === "open_app") await openApp(action, index);
      if (action.kind === "key") await x("key", "--clearmodifiers", [...(action.modifiers ?? []), action.key].join("+"));
      if (action.kind === "type") await x("type", "--clearmodifiers", "--delay", "0", "--", action.text);
      if (action.kind === "pointer" || action.kind === "scroll") {
        await x("mousemove", String(action.x), String(action.y));
        if (action.kind === "scroll") {
          await x("click", "--repeat", String(action.amount ?? 3), { up: "4", down: "5", left: "6", right: "7" }[action.direction]);
        } else if (action.type !== "move") {
          const button = action.button === "right" ? "3" : "1";
          if (action.type === "down") held.add(button);
          await x(action.type === "click" ? "click" : `mouse${action.type}`, button);
          if (action.type === "up") held.delete(button);
        }
      }
    }
  } finally {
    for (const button of held) await run("/usr/bin/xdotool", ["mouseup", button], { timeout: 1_000 });
  }
}

export function createDesktopOperations(getCdp: (signal: AbortSignal) => Cdp | Promise<Cdp>, key: string, marker = LOGIN_USED, staging = "/opt/ownbot/desktop-run/session",
  documentViews = "/var/lib/ownbot-desktop/document-views", launchApp = launchDesktopApp,
) {
  let protectedProfile = existsSync(marker);
  let suppressNames = protectedProfile;
  const secrets = new Set<string>();
  const protect = (value: string) => {
    if (!protectedProfile) {
      writeFileSync(marker, "", { mode: 0o600 });
      protectedProfile = true;
    }
    if (secrets.size > 4096) {
      suppressNames = true;
      secrets.clear();
    }
    if (!suppressNames) {
      const utf8 = Buffer.from(value);
      const encoded = encodeURIComponent(utf8.toString("utf8"));
      const form = new URLSearchParams({ x: value }).toString().slice(2);
      secrets.add(value);
      secrets.add(encoded);
      secrets.add(form);
      secrets.add(utf8.toString("base64"));
      secrets.add(utf8.toString("base64url"));
    }
  };
  const redact = (text: string) => {
    if (suppressNames) return "";
    for (const value of [...secrets].sort((a, b) => b.length - a.length)) text = text.replaceAll(value, "[redacted]");
    return text;
  };
  let browser: { cdp: Cdp; operate: ReturnType<typeof browserOps> } | undefined;
  let refSequence = 0;
  const getBrowser = async (signal: AbortSignal) => {
    const cdp = await getCdp(signal);
    if (browser?.cdp !== cdp) browser = { cdp, operate: browserOps(cdp, key, protect, redact, staging, () => `e${++refSequence}`) };
    return browser.operate;
  };
  const operate = async (operation: DesktopOperation, signal: AbortSignal, workspace?: BrowserWorkspace): Promise<DesktopResult> => {
    if (operation.command === "takeover") return { ok: true };
    if (protectedProfile && (operation.command === "observe" ||
        (operation.command === "actions" && operation.actions.some((action) => action.kind !== "open_app" || action.app !== "browser")))) return { error: "action_refused" };
    if (operation.command === "actions") {
      await desktopAct(operation, signal, async ({ app, path }, index) => {
        if (app === "browser") return (await getBrowser(signal)).openBrowser(signal);
        if (path === undefined) return launchApp(app, undefined, signal);
        if (!workspace) throw new Error("Workspace transfer is unavailable");
        const directory = await mkdtemp(join(documentViews, "view-"));
        const extension = extname(path).toLowerCase();
        const document = join(directory, `document${/^\.[a-z0-9]{1,12}$/.test(extension) ? extension : ""}`);
        try {
          await workspace.upload(index, 0, document, signal);
          await chmod(document, 0o400);
          await launchApp(app, document, signal);
        } catch (error) {
          await rm(directory, { recursive: true, force: true });
          throw error;
        }
      });
      return { ok: true };
    }
    if (operation.command === "observe") {
      for (const quality of [60, 35, 15, 5]) {
        const { stdout } = await run("/usr/bin/import", ["-window", "root", "-quality", String(quality), "jpeg:-"], {
          signal, timeout: 4_000, encoding: "buffer", maxBuffer: 1024 * 1024,
        });
        // The provider MCP relay carries one bounded frame, including the base64 expansion.
        if (stdout.length <= 44 * 1024) return { image: stdout.toString("base64"), mimeType: "image/jpeg", width: 1280, height: 800 };
      }
      return { error: "unavailable" };
    }
    return (await getBrowser(signal))(operation, signal, workspace);
  };
  return Object.assign(operate, {
    redact,
    isProfileProtected: () => protectedProfile,
    protectedInput: async (value: string, signal: AbortSignal) => (await getBrowser(signal)).protectedInput(value, signal),
  });
}

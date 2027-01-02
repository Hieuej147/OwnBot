import { isDeepStrictEqual } from "node:util";
import { EventType, type ActivityDeltaEvent, type ActivitySnapshotEvent } from "@ag-ui/core";
import { assembleOps, updateDataModel } from "@ag-ui/a2ui-toolkit";
import {
  A2UI_CATALOG, A2UI_MAX_BYTES, A2UI_MAX_SURFACES, A2UI_PREVIEW_ACTIVITY, HTML_RENDER_ARGUMENT_MAX_BYTES, HTML_RENDER_MAX_BYTES, HTML_RENDER_MAX_CHARS,
  HTML_RENDER_TOOL, HtmlPagePreviewSchema, TOOL_CALL, UI_SHOW_ARGUMENT_MAX_BYTES, UI_SHOW_TOOL, UiShowHelpSchema, UiShowPreviewInputSchema,
  RichUiPreviewPresentationSchema, a2uiBytes, a2uiCatalog, a2uiDisplayTitle, partialA2uiFlow, buildA2uiCompositionPreview, holdsCredential, ownBotCatalogId, redactCliOutput,
  type A2uiPreviewSurface, type HtmlPagePreview, type RichUiPreview, type UiShowFailure, type UiShowInput,
} from "@ownbot/contracts";
import { PartialToolJson } from "./partial-tool-json.ts";
import type { ToolOutcome } from "../tools/governed.ts";

const MAX_OPEN_CALLS = 4;
const MAX_CALL_KEYS = 64;
const SNAPSHOT_INTERVAL_MS = 100;
// A live page is resent whole at every snapshot, so its preview stops growing past this size.
export const HTML_PREVIEW_MAX_CHARS = 64_000;
const TOKEN_STEP = 20;
// URLs are the longest display strings the template schemas accept.
const MAX_DISPLAY_STRING = 2_048;
type Tool = typeof UI_SHOW_TOOL | typeof HTML_RENDER_TOOL;
const isPreviewTool = (name: string): name is Tool => name === UI_SHOW_TOOL || name === HTML_RENDER_TOOL;

export function richUiPreviewOutcome({ error, content }: ToolOutcome): "removed" | "retrying" | "failed" {
  if (!error || error === "refused") return "removed";
  if (error === "invalid_arguments") {
    try {
      const failure = JSON.parse(content) as Partial<UiShowFailure> | null;
      if (failure?.code === "invalid_arguments" && typeof failure.retriesLeft === "number" && failure.retriesLeft > 0) return "retrying";
    } catch { /* An unstructured tool error cannot reserve a retry slot. */ }
  }
  return "failed";
}

type Call = {
  offered: string;
  args: PartialToolJson;
  bytes: number;
  target?: Tool;
  surfaceId?: string;
  pending: boolean;
  startOnly?: boolean;
  lastContent?: string;
  surface?: A2uiPreviewSurface;
  htmlLength?: number;
  tokens: number;
};

function inspectString(value: string): void {
  if (value.includes("\0") || (value.length <= MAX_DISPLAY_STRING && redactCliOutput(value) !== value)) {
    throw new Error("Sensitive preview input");
  }
}

export function a2uiPayload(input: UiShowInput) {
  return "components" in input ? { components: input.components, data: input.data } : {
    components: [{ id: "root", component: a2uiCatalog[input.template].component, data: { path: "/data" } }],
    data: { data: input.data },
  };
}

export function makeA2uiOperations(surfaceId: string, input: UiShowInput) {
  const { components, data } = a2uiPayload(input);
  const operations = assembleOps({ intent: "create", surfaceId, catalogId: A2UI_CATALOG, components, data });
  if (input.theme) operations[0] = { version: "v0.9", createSurface: { surfaceId, catalogId: A2UI_CATALOG, theme: input.theme } };
  // The toolkit omits the data operation for an empty object.
  if (!Object.keys(data).length) operations.push(updateDataModel(surfaceId, data));
  return operations;
}

export function richUiPreviewFrame(content: RichUiPreview): ActivitySnapshotEvent | ActivityDeltaEvent {
  const fields = { activityType: A2UI_PREVIEW_ACTIVITY, messageId: content.surfaceId };
  return content.status === "building" ? { ...fields, type: EventType.ACTIVITY_SNAPSHOT, content, replace: true }
    : { ...fields, type: EventType.ACTIVITY_DELTA, patch: [{ op: "replace", path: "", value: content }] };
}

function completeHtmlPrefix(html: string): string {
  let cursor = 0;
  while ((cursor = html.indexOf("<", cursor)) !== -1) {
    const start = cursor++;
    if (cursor < html.length && !/[a-z!?/]/i.test(html[cursor]!)) continue;
    if (html.startsWith("<!--", start)) {
      const end = html.indexOf("-->", start + 4);
      if (end === -1) { html = html.slice(0, start); break; }
      cursor = end + 3;
      continue;
    }
    let quote: string | undefined;
    while (cursor < html.length) {
      const char = html[cursor++]!;
      if (quote) {
        if (char === quote) quote = undefined;
      } else if (char === '"' || char === "'") quote = char;
      else if (char === ">") break;
    }
    if (quote || html[cursor - 1] !== ">") { html = html.slice(0, start); break; }
  }
  const amp = html.lastIndexOf("&");
  return amp !== -1 && /^&(?:[a-z][a-z0-9]*|#(?:\d*|x[\da-f]*))?$/i.test(html.slice(amp)) ? html.slice(0, amp) : html;
}

function previewPage(call: Call): HtmlPagePreview | undefined {
  const prefix = call.offered === TOOL_CALL ? ["arguments"] : [];
  const source = call.args.string([...prefix, "html"]);
  if (!source) return;
  if (source.length > HTML_RENDER_MAX_CHARS || Buffer.byteLength(source) > HTML_RENDER_MAX_BYTES) throw new RangeError("Preview too large");
  const title = call.args.string([...prefix, "title"])?.trim() || undefined;
  const summary = call.args.string([...prefix, "summary"])?.trim() || undefined;
  const width = HtmlPagePreviewSchema.shape.width.safeParse(call.args.field([...prefix, "width"])).data;
  if ([source, title, summary].some((value) => value !== undefined && holdsCredential(value))) throw new Error("Sensitive preview input");
  if ((call.htmlLength ?? 0) >= HTML_PREVIEW_MAX_CHARS) return;
  // Preview pages run no scripts, so their source stays off the stream.
  const html = completeHtmlPrefix(source.slice(0, HTML_PREVIEW_MAX_CHARS).replace(/[\uD800-\uDBFF]$/u, ""))
    .replace(/<script\b[\s\S]*?(?:<\/script\s*>|$)/gi, "");
  if (html.length <= (call.htmlLength ?? 0)) return;
  return HtmlPagePreviewSchema.parse({ title, summary, html, ...(width !== undefined ? { width } : {}) });
}

function previewInput(args: PartialToolJson, wrapped: boolean): UiShowInput | undefined {
  const prefix = wrapped ? ["arguments"] : [];
  const template = args.field([...prefix, "template"]);
  const width = args.field([...prefix, "width"]);
  const theme = args.field([...prefix, "theme"]);
  const components = args.field([...prefix, "components"], true);
  if (Array.isArray(components)) {
    if (template !== undefined || args.field([...prefix, "help"]) !== undefined) return;
    const next = args.partial([...prefix, "components", components.length]);
    const nodes = next && typeof next === "object" && "component" in next &&
      ["Custom", "Flow", "ImageGallery"].includes(String(next.component)) ? [...components, next] : components;
    const input = buildA2uiCompositionPreview(nodes, args.partial([...prefix, "data"]), args.field([...prefix, "summary"]), width, theme);
    if (!input) return;
    JSON.stringify(input, (_key, value: unknown) => {
      if (typeof value === "string" && (value.includes("\0") || redactCliOutput(value) !== value)) throw new Error("Sensitive preview input");
      return value;
    });
    return input;
  }
  const title = args.field([...prefix, "data", "title"]);
  if (typeof title !== "string") return;
  const field = (key: string, open = false) => args.field([...prefix, "data", key], open);
  const list = (key: string) => field(key, true) ?? [];
  // The shape and headings are atomic, while the data arrays contribute only closed members.
  let data: unknown;
  switch (template) {
    case "comparison":
      if (field("columns") === undefined) return;
      data = { title, columns: field("columns"), items: list("items") };
      break;
    case "chart": {
      const kind = field("kind");
      if (kind === undefined) return;
      if (kind === "pie") data = { title, kind, unit: field("unit"), slices: list("slices") };
      else if (kind === "scatter") {
        const complete = list("series");
        const series = Array.isArray(complete) ? [...complete] : complete;
        if (Array.isArray(series)) {
          const path = [...prefix, "data", "series", series.length];
          const label = args.field([...path, "label"]);
          const points = args.field([...path, "points"], true);
          if (label !== undefined && Array.isArray(points) && points.length > 0) series.push({ label, points });
        }
        data = { title, kind, xLabel: field("xLabel"), yLabel: field("yLabel"), series };
      }
      else {
        if (field("series") === undefined) return;
        data = { title, kind, unit: field("unit"), series: field("series"), points: list("points"),
          ...(kind === "combo" ? { secondaryUnit: field("secondaryUnit") } : {}) };
      }
      break;
    }
    case "itinerary":
      data = { title, stops: list("stops") };
      break;
    case "flow": {
      const nodes = list("nodes");
      if (!Array.isArray(nodes) || !nodes.length) return;
      data = partialA2uiFlow({ title, direction: field("direction"), nodes, edges: list("edges") });
      if (!data) return;
      break;
    }
    case "stats":
      data = { title, image: field("image"), link: field("link"), items: list("items") };
      break;
    default:
      return;
  }
  const parsed = UiShowPreviewInputSchema.safeParse({ template, data, width, theme, summary: args.field([...prefix, "summary"]) ?? title });
  if (!parsed.success) return;
  const result = parsed.data;
  // Schema normalization can trim an overlong raw value into a valid display string.
  JSON.stringify(result, (_key, value: unknown) => {
    if (typeof value === "string") inspectString(value);
    return value;
  });
  // Zod returns a copy. Artifact IDs require an ownership check during final execution.
  if (result.template === "stats" && result.data.image && "artifactId" in result.data.image) delete result.data.image;
  if (result.template === "comparison" || result.template === "itinerary") {
    const items = result.template === "comparison" ? result.data.items : result.data.stops;
    for (const item of items) if (item.image && "artifactId" in item.image) delete item.image;
  }
  return result;
}

function presentation(args: PartialToolJson, offered: string, tool: Tool) {
  const prefix = offered === TOOL_CALL ? ["arguments"] : [];
  const template = args.field([...prefix, "template"]);
  const block = args.field([...prefix, "components", 0, "component"]);
  const schema = RichUiPreviewPresentationSchema.shape;
  const safeText = (value: string | undefined) => value && !holdsCredential(value) && redactCliOutput(value) === value ? value : undefined;
  const rawTitle = tool === HTML_RENDER_TOOL ? args.field([...prefix, "title"])
    : args.field([...prefix, "data", "title"]) ?? args.field([...prefix, "components", 0, "data", "title"]) ??
      args.field([...prefix, "components", 0, "title"]);
  const title = safeText(schema.title.safeParse(rawTitle).data);
  const summary = safeText(schema.summary.safeParse(args.field([...prefix, "summary"])).data);
  const width = schema.width.safeParse(args.field([...prefix, "width"])).data;
  const kind = schema.template.safeParse(template ?? (block === "Flow" ? "flow" : block)).data;
  return { ...(title ? { title } : {}), ...(summary ? { summary } : {}), ...(width ? { width } : {}), ...(kind ? { template: kind } : {}) };
}

/** A run-scoped consumer of untrusted tool argument deltas. IDs and operations originate here. */
export function createRichUiPreview({ runId, botName, allowed, publish, now = () => performance.now() }: {
  runId: string;
  botName: string;
  allowed: (target: Tool, offered: string) => boolean;
  publish: (content: RichUiPreview) => void;
  now?: () => number;
}) {
  const calls = new Map<string, Call>();
  const seen = new Set<string>();
  const claimed = new Map<string, { tool: Tool; presentation: ReturnType<typeof presentation> }>();
  let retry: { surfaceId: string; tool: Tool; presentation: ReturnType<typeof presentation> } | undefined;
  let surfaces = 0;
  let lastSnapshot = -Infinity;
  let timer: ReturnType<typeof setTimeout> | undefined;
  let closed = false;
  const send = publish;
  const remove = (surfaceId: string) => send({ surfaceId, runId, status: "removed" });

  function identity(tool: Tool): string | undefined {
    if (retry?.tool === tool) {
      const { surfaceId } = retry;
      retry = undefined;
      return surfaceId;
    }
    if (retry) {
      send({ surfaceId: retry.surfaceId, runId, tool: retry.tool, status: "failed", ...retry.presentation });
      retry = undefined;
    }
    if (surfaces >= A2UI_MAX_SURFACES) return;
    surfaces++;
    return crypto.randomUUID();
  }

  function flush() {
    if (timer) clearTimeout(timer);
    timer = undefined;
    if (closed) return;
    for (const [key, call] of [...calls]) {
      if (!call.pending || !call.target || !call.surfaceId) continue;
      const delay = lastSnapshot + SNAPSHOT_INTERVAL_MS - now();
      if (delay > 0) {
        timer = setTimeout(flush, Math.ceil(delay));
        return;
      }
      call.pending = false;
      const tokens = Math.floor(call.bytes / (4 * TOKEN_STEP)) * TOKEN_STEP;
      try {
        // Start-only adapters can announce the slot while the host validates the complete call.
        const input = call.target === UI_SHOW_TOOL && !call.startOnly
          ? previewInput(call.args, call.offered === TOOL_CALL) : undefined;
        const title = input && a2uiDisplayTitle(input);
        const surface = input ? {
          surfaceId: call.surfaceId, summary: input.summary, botName, catalogId: A2UI_CATALOG,
          catalogRevision: 1, schemaVersion: "0.9.1", revision: 1,
          ...(input.width ? { width: input.width } : {}), ...(title ? { title } : {}),
          a2ui_operations: makeA2uiOperations(call.surfaceId, input),
        } : call.surface;
        if (surface && a2uiBytes(surface) > A2UI_MAX_BYTES) throw new RangeError("Preview too large");
        const page = call.target === HTML_RENDER_TOOL && !call.startOnly ? previewPage(call) : undefined;
        if (!page && call.htmlLength !== undefined) continue;
        const fields = presentation(call.args, call.offered, call.target);
        const serialized = JSON.stringify({ surface, fields });
        if (!page && serialized === call.lastContent && tokens === call.tokens) continue;
        call.lastContent = serialized;
        if (surface) call.surface = surface;
        if (page) call.htmlLength = page.html.length;
        call.tokens = tokens;
        lastSnapshot = now();
        send({ status: "building", surfaceId: call.surfaceId, runId, tool: call.target, progressTokens: tokens, ...fields,
          ...(surface ? { surface } : {}), ...(page ? { page } : {}) });
        // Rotate after a send so another open call can publish at the next interval.
        calls.delete(key);
        calls.set(key, call);
      } catch {
        discard(key);
      }
    }
    if ([...calls.values()].some((call) => call.pending && call.surfaceId)) {
      timer = setTimeout(flush, SNAPSHOT_INTERVAL_MS);
    }
  }

  function discard(key: string) {
    const call = calls.get(key);
    calls.delete(key);
    if (call?.surfaceId) remove(call.surfaceId);
  }

  function ingest(callKey: string, offered: string, delta: string, startOnly = false) {
    if (closed || !callKey || callKey.length > 256 || (!isPreviewTool(offered) && offered !== TOOL_CALL)) return;
    let call = calls.get(callKey);
    if (!call) {
      if (seen.size >= MAX_CALL_KEYS || seen.has(callKey)) return;
      seen.add(callKey);
      if (calls.size >= MAX_OPEN_CALLS || (isPreviewTool(offered) && !allowed(offered, offered))) return;
      call = { offered, bytes: 0, pending: false, tokens: 0, startOnly, args: new PartialToolJson(inspectString) };
      calls.set(callKey, call);
    }
    if (call.offered !== offered) return discard(callKey);
    const max = (call.target ?? offered) === UI_SHOW_TOOL ? UI_SHOW_ARGUMENT_MAX_BYTES : HTML_RENDER_ARGUMENT_MAX_BYTES;
    if (delta.length > max || (call.bytes += Buffer.byteLength(delta)) > max) return discard(callKey);
    try {
      call.args.append(delta);
    } catch {
      return discard(callKey);
    }
    if (!call.target) {
      const id = offered === TOOL_CALL ? call.args.field(["id"]) : offered;
      if (id === undefined) return;
      if (typeof id !== "string") return discard(callKey);
      const target = ownBotCatalogId(id);
      if (!isPreviewTool(target) || !allowed(target, offered) || (target === UI_SHOW_TOOL && call.bytes > UI_SHOW_ARGUMENT_MAX_BYTES)) return discard(callKey);
      call.target = target;
    }
    const prefix = offered === TOOL_CALL ? ["arguments"] : [];
    if (call.target === UI_SHOW_TOOL && call.args.field([...prefix, "help"]) === true ||
      call.target === HTML_RENDER_TOOL && call.args.field([...prefix, "replace"], true) !== undefined) {
      if (call.surfaceId) surfaces--;
      return discard(callKey);
    }
    if (!call.surfaceId) {
      const surfaceId = identity(call.target);
      if (!surfaceId) return discard(callKey);
      call.surfaceId = surfaceId;
    }
    call.pending = true;
    flush();
  }

  function claim(offered: string, target: Tool, args: Record<string, unknown>, enabled: boolean): string | undefined {
    if (closed) return;
    // MCP requests have no provider call key. Match the whole input and tool, never FIFO by name.
    const matches = [...calls].filter(([, call]) =>
      call.offered === offered && call.target === target && isDeepStrictEqual(call.args.complete, args));
    // A help request returns instructions, not a visual: it never holds a slot.
    const input = offered === TOOL_CALL ? args.arguments : args;
    const help = UiShowHelpSchema.safeParse(input).success;
    const replacing = target === HTML_RENDER_TOOL && input !== null && typeof input === "object" && Object.hasOwn(input, "replace");
    if (help || replacing || !enabled || !allowed(target, offered) || matches.length > 1) {
      for (const [key] of matches) discard(key);
      return;
    }
    const [key, prior] = matches[0] ?? [];
    if (key) calls.delete(key);
    const surfaceId = prior?.surfaceId ?? identity(target);
    if (!surfaceId) return;
    const argsReader = prior?.args ?? new PartialToolJson(() => {});
    if (!prior) {
      try { argsReader.append(JSON.stringify(args)); } catch { /* Show the generic status. */ }
    }
    const fields = presentation(argsReader, offered, target);
    const previewTitle = prior?.surface?.title;
    if (!fields.title && previewTitle) fields.title = previewTitle;
    claimed.set(surfaceId, { tool: target, presentation: fields });
    if (prior?.lastContent === undefined && now() - lastSnapshot >= SNAPSHOT_INTERVAL_MS) {
      lastSnapshot = now();
      send({ status: "building", surfaceId, runId, tool: target, progressTokens: Math.floor(a2uiBytes(args) / 4), ...fields });
    }
    return surfaceId;
  }

  function finish(surfaceId: string, outcome: "retrying" | "failed" | "removed") {
    const slot = claimed.get(surfaceId);
    if (!slot) return;
    const { tool, presentation } = slot;
    claimed.delete(surfaceId);
    if (closed) return;
    if (outcome === "retrying") {
      if (retry) remove(retry.surfaceId);
      retry = { surfaceId, tool, presentation };
      send({ surfaceId, runId, tool, status: "retrying" });
    } else {
      if (outcome === "failed") send({ surfaceId, runId, tool, status: "failed", ...presentation });
      else remove(surfaceId);
    }
  }

  function close(finished = false) {
    closed = true;
    if (timer) clearTimeout(timer);
    timer = undefined;
    for (const key of calls.keys()) discard(key);
    for (const surfaceId of claimed.keys()) remove(surfaceId);
    if (retry) {
      if (finished) send({ surfaceId: retry.surfaceId, runId, tool: retry.tool, status: "failed", ...retry.presentation });
      else remove(retry.surfaceId);
    }
    retry = undefined;
    claimed.clear();
  }

  return { ingest, claim, finish, close, discard };
}

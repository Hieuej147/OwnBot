import { EventType, type ActivitySnapshotEvent } from "@ag-ui/core";
import { updateDataModel, validateA2UIComponents } from "@ag-ui/a2ui-toolkit";
import type { ArtifactStore } from "@ownbot/adapter-kit";
import {
  A2UI_ACTIVITY, A2UI_CATALOG, A2UI_MAX_ATTEMPTS, A2UI_MAX_BYTES, A2UI_MAX_SURFACES,
  HTML_PAGE_OPERATION_PREFIX, HTML_RENDER_MAX_BYTES, HtmlRenderInputSchema, UI_SHOW_ARGUMENT_MAX_BYTES,
  a2uiBytes, a2uiCompositionCatalog, applyA2uiDataUpdates, A2uiSurfaceSchema, HtmlPageSurfaceSchema, isInlineArtifactMedia, holdsCredential, readA2uiSurfaceInput, redactCliOutput, resolveA2uiComposition,
  UI_SHOWN_NOTE, UiCloseInputSchema, UiShowCompositionInputSchema, UiShowHelpSchema, UiShowInputSchema, UiShowTemplateInputSchema, UiUpdateInputSchema,
  type A2uiMediaResolution, type A2uiImage, type A2uiSurface, type RichUiSurface, type UiShowFailure, type UiShowInput, type UiShowTemplateInput,
} from "@ownbot/contracts";
import { ArtifactError, getArtifact, getArtifacts, getArtifactByOperation, getThreadSurface, type ArtifactVersionInput, type Db } from "@ownbot/db";
import type { ZodError, ZodIssue, ZodType } from "zod";
import { discardStagedArtifacts, stageArtifactVersion } from "../services/artifacts.ts";
import { uiShowHelp } from "./ui-show-help.ts";
import { a2uiPayload, makeA2uiOperations } from "./rich-ui-preview.ts";

function failure(code: UiShowFailure["code"], retriesLeft: number, message: string): UiShowFailure {
  return { code, retriesLeft, issues: [{ path: [], code, message }] };
}

function templateImages(input: UiShowTemplateInput) {
  switch (input.template) {
    case "comparison": return input.data.items.map(({ image }, index) => ({ image, path: ["data", "items", index, "image"] }));
    case "itinerary": return input.data.stops.map(({ image }, index) => ({ image, path: ["data", "stops", index, "image"] }));
    case "stats": return [{ image: input.data.image, path: ["data", "image"] }];
    case "chart": case "flow": return [];
  }
}

type MediaField = { kind: A2uiMediaResolution["kind"]; path: (string | number)[] } & ({ id: string } | { url: string });

function mediaFields(input: UiShowInput): MediaField[] {
  const fields: MediaField[] = [];
  const add = (media: { artifactId?: string | undefined; url?: string | undefined } | undefined, kind: MediaField["kind"], path: MediaField["path"]) => {
    if (media?.artifactId) fields.push({ id: media.artifactId.toLowerCase(), kind, path });
    else if (media?.url) fields.push({ url: media.url, kind, path });
  };
  const addImage = (image: A2uiImage | undefined, path: MediaField["path"]) => add(image, "image", path);
  if ("template" in input) {
    for (const { image, path } of templateImages(input)) addImage(image, path);
    return fields;
  }
  const indices = new Map(input.components.map(({ id }, index) => [id, index]));
  const root = resolveA2uiComposition(input);
  const pending = root ? [root] : [];
  for (const { component, children } of pending) {
    pending.push(...children);
    const path = ["components", indices.get(component.id)!];
    switch (component.component) {
      case "Image": add(component, "image", path); break;
      case "Avatar": add(component, "image", path); break;
      case "AvatarGroup":
        component.items.forEach((item, index) => add(item, "image", [...path, "items", index]));
        break;
      case "RadioCards":
        component.options.forEach(({ imageUrl, artifactId }, index) =>
          add({ url: imageUrl, artifactId }, "image", [...path, "options", index]));
        break;
      case "Video": add(component, "video", path); break;
      case "AudioPlayer": add(component, "audio", path); break;
      case "Model3D": add(component, "model", path); break;
      case "Table":
        component.data.items.forEach(({ image }, index) => addImage(image, [...path, "data", "items", index, "image"]));
        break;
      case "Itinerary":
        component.data.stops.forEach(({ image }, index) => addImage(image, [...path, "data", "stops", index, "image"]));
        break;
      case "Stats": addImage(component.data.image, [...path, "data", "image"]); break;
      case "ImageGallery":
        component.data.items.forEach((item, index) => add(item, "image", [...path, "data", "items", index, "artifactId"]));
        break;
    }
  }
  return fields;
}

const componentRef = { format: "componentRef" };
const childItems = { type: "array", items: { properties: { child: componentRef } } };
const referenceProperties: Record<string, Record<string, unknown>> = {
  Tabs: { tabs: childItems }, Accordion: { items: childItems },
  Modal: { trigger: componentRef, content: componentRef }, Popover: { trigger: componentRef, content: componentRef },
};
const compositionCatalog = { components: Object.fromEntries(Object.keys(a2uiCompositionCatalog).map((name) => [
  name, { properties: referenceProperties[name] },
])) };
const nativeUpdateInput = UiCloseInputSchema.extend({ input: UiShowInputSchema });

function parseUiArguments<Output>(schema: ZodType<Output>, input: unknown) {
  const original = schema.safeParse(input);
  if (original.success || !input || typeof input !== "object" || Array.isArray(input)) return original;
  const repaired = { ...input } as Record<string, unknown>;
  for (const issue of original.error.issues) {
    const [key] = issue.path;
    if (issue.code !== "invalid_type" || issue.received !== "string" ||
      (issue.expected !== "object" && issue.expected !== "array") ||
      issue.path.length !== 1 || typeof key !== "string" || typeof repaired[key] !== "string") return original;
    try {
      repaired[key] = JSON.parse(repaired[key]);
    } catch {
      return original;
    }
  }
  const parsed = schema.safeParse(repaired);
  return parsed.success ? parsed : original;
}

function enumOptions(issue: ZodIssue): unknown[] {
  if (issue.code === "invalid_enum_value" || issue.code === "invalid_union_discriminator") return issue.options;
  if (issue.code === "invalid_literal") return [issue.expected];
  return [];
}

function uiArgumentIssues(issues: ZodIssue[]) {
  return issues.flatMap((issue): { issue: ZodIssue; options: unknown[] }[] => {
    if (issue.code !== "invalid_union") return [{ issue, options: enumOptions(issue) }];
    const byPath = new Map<string, { issue: ZodIssue; options: unknown[] }>();
    for (const error of issue.unionErrors) for (const nested of uiArgumentIssues(error.issues)) {
      if (!nested.options.length) continue;
      const key = JSON.stringify(nested.issue.path);
      const previous = byPath.get(key);
      if (previous) previous.options.push(...nested.options);
      else byPath.set(key, nested);
    }
    return byPath.size ? [...byPath.values()] : [{ issue, options: [] }];
  });
}

const SURFACE_LIMIT_MESSAGE = `This run already shows ${A2UI_MAX_SURFACES} visuals. Update an open visual with ui_update, or answer in text.`;

export function createUiShowRun({ db, userId, threadId, botName, pages, resolveMedia }: {
  db: Db; userId: string; threadId: string; botName: string;
  resolveMedia?: (url: string, kind: MediaField["kind"], toolCallId: string) => Promise<A2uiMediaResolution | undefined>;
  pages?: { store: ArtifactStore; botId: string; threadId: string; runId: string; signal: AbortSignal; maxBytes: number };
}) {
  let failures = 0;
  let opened = 0;
  const active = new Map<string, string | undefined>();
  const staged = new Map<string, { surface: RichUiSurface; artifact?: ArtifactVersionInput; created: boolean }>();
  const retriesLeft = () => A2UI_MAX_ATTEMPTS - failures - 1;

  function begin(toolCallId: string, raw: string | null, maxBytes = UI_SHOW_ARGUMENT_MAX_BYTES, surfaceId?: string): UiShowFailure | undefined {
    if (failures >= A2UI_MAX_ATTEMPTS) return failure("attempt_limit", 0, "Answer in text. Three consecutive rich UI calls failed.");
    if (raw === null || Buffer.byteLength(raw) > maxBytes) {
      return failure("invalid_arguments", A2UI_MAX_ATTEMPTS - ++failures, `Tool arguments exceed ${maxBytes} UTF-8 bytes.`);
    }
    active.set(toolCallId, surfaceId);
  }

  function invalid(error: ZodError, describeEnums = false): UiShowFailure {
    return {
      code: "invalid_arguments", retriesLeft: retriesLeft(),
      issues: (describeEnums ? uiArgumentIssues(error.issues) : error.issues.map((issue) => ({ issue, options: [] })))
        .slice(0, 8).map(({ issue, options }) => ({
        path: issue.path.slice(0, 16).map((part) => typeof part === "string" ? redactCliOutput(part).slice(0, 80) : part),
        code: issue.code,
        message: options.length ? `Use one of: ${[...new Set(options)].map((value) => JSON.stringify(value)).join(", ")}.`
          : issue.code === "unrecognized_keys" ? "Remove unknown fields."
          : issue.code === "invalid_union" ? "Use one of the documented shapes."
          : issue.code === "invalid_enum_value" || issue.code === "invalid_literal" || issue.code === "invalid_union_discriminator" ? "Use one of the documented values."
          : issue.message.slice(0, 200),
      })),
    };
  }

  function stage(toolCallId: string, surface: RichUiSurface, artifact?: ArtifactVersionInput) {
    const created = surface.revision === 1;
    if (created) opened++;
    staged.set(toolCallId, { surface, artifact, created });
    return "closed" in surface && surface.closed
      ? { surfaceId: surface.surfaceId, revision: surface.revision, status: "closed" as const }
      : { surfaceId: surface.surfaceId, revision: surface.revision, status: "shown" as const, note: UI_SHOWN_NOTE };
  }

  function unavailable(toolCallId: string) {
    if (!active.has(toolCallId)) return failure("run_unavailable", 0, "Rich UI is unavailable in this run.");
    if (opened >= A2UI_MAX_SURFACES) return failure("surface_limit", 0, SURFACE_LIMIT_MESSAGE);
  }

  async function show(toolCallId: string, anchorMessageId: string, input: unknown) {
    if (active.has(toolCallId) && input !== null && typeof input === "object" && Object.hasOwn(input, "help")) {
      const help = UiShowHelpSchema.safeParse(input);
      return help.success ? uiShowHelp : invalid(help.error, true);
    }
    const refused = unavailable(toolCallId);
    if (refused) return refused;

    const composing = input !== null && typeof input === "object" && Object.hasOwn(input, "components");
    const parsed = parseUiArguments<UiShowInput>(composing ? UiShowCompositionInputSchema : UiShowTemplateInputSchema, input);
    if (!parsed.success) return invalid(parsed.error, true);
    const surfaceId = active.get(toolCallId) ?? crypto.randomUUID();
    return validateAndStage(toolCallId, parsed.data, { surfaceId, anchorMessageId, toolCallId, revision: 1, botName,
      catalogId: A2UI_CATALOG, catalogRevision: 1, schemaVersion: "0.9.1" });
  }

  async function validateAndStage(toolCallId: string, input: UiShowInput, fields: Omit<A2uiSurface, "summary" | "a2ui_operations">,
    modelUpdate?: { base: unknown; changes: Array<{ path: string; value?: unknown }> }) {
    const composing = "components" in input;
    const { surfaceId } = fields;
    const a2ui_operations = makeA2uiOperations(surfaceId, input);
    if (modelUpdate) {
      a2ui_operations.splice(2, 1, updateDataModel(surfaceId, modelUpdate.base),
        ...modelUpdate.changes.map(({ path, value }) => updateDataModel(surfaceId, value, path)));
    }
    let sensitive = false;
    JSON.stringify(a2ui_operations, (key, value: unknown) => {
      if (!sensitive && ((typeof value === "string" && value !== redactCliOutput(value)) ||
        (composing && key !== redactCliOutput(key)))) sensitive = true;
      return value;
    });
    if (sensitive || input.summary !== redactCliOutput(input.summary)) {
      return failure("invalid_arguments", retriesLeft(), "Remove sensitive values from the surface.");
    }
    const media = mediaFields(input);
    const attachments = media.filter((field) => "id" in field);
    if (attachments.length) {
      const ids = [...new Set(attachments.map(({ id }) => id))];
      const owned = new Map((await getArtifacts(db, userId, ids)).filter((row) => !row.pendingChatUpload).map(({ id, mediaType }) => [id, mediaType]));
      const missing = attachments.find(({ id, kind }) => !isInlineArtifactMedia(owned.get(id) ?? "", kind));
      if (missing) return {
        code: "invalid_arguments" as const, retriesLeft: retriesLeft(),
        issues: [{ path: missing.path, code: `${missing.kind}_unavailable`, message: `Choose ${missing.kind === "video" ? "a" : "an"} ${missing.kind} attachment the person can read.` }],
      };
    }

    const payload = a2uiPayload(input);
    // The strict contract resolves relative and escaped pointers against their render scopes.
    const checked = validateA2UIComponents(composing ? { ...payload, catalog: compositionCatalog, validateBindings: false } : payload);
    if (!checked.valid) {
      if (!composing) throw new Error("The built-in rich UI template is invalid.");
      return {
        code: "invalid_arguments" as const, retriesLeft: retriesLeft(),
        issues: checked.errors.slice(0, 8).map(({ code, path }) => ({
          code, path: [path.slice(0, 160)], message: "Check the component catalog and child references.",
        })),
      };
    }
    const surface: A2uiSurface = { ...fields, a2ui_operations, summary: input.summary, ...(input.width ? { width: input.width } : {}) };
    delete surface.resolvedMedia;
    if (a2uiBytes(surface) > A2UI_MAX_BYTES) return failure("invalid_arguments", retriesLeft(), "The surface exceeds 256 KiB.");
    if (!readA2uiSurfaceInput(surface)) return failure("invalid_arguments", retriesLeft(), "Check the resulting surface data and component bindings.");
    if (resolveMedia) {
      const resolved = new Map<string, A2uiMediaResolution>();
      for (const field of media) {
        if (!("url" in field)) continue;
        const result = await resolveMedia(field.url, field.kind, toolCallId);
        if (result) resolved.set(result.kind + ":" + result.url, result);
      }
      if (resolved.size) {
        surface.resolvedMedia = [];
        for (const item of resolved.values()) {
          surface.resolvedMedia.push(item);
          if (a2uiBytes(surface) > A2UI_MAX_BYTES) surface.resolvedMedia.pop();
        }
        if (!surface.resolvedMedia.length) delete surface.resolvedMedia;
      }
    }
    return stage(toolCallId, surface);
  }

  async function target<Surface extends RichUiSurface>({ surfaceId, expectedRevision }: { surfaceId: string; expectedRevision: number }, schema: ZodType<Surface>) {
    const row = await getThreadSurface(db, { userId, threadId, surfaceId: surfaceId.toLowerCase() });
    const parsed = schema.safeParse(row?.surface);
    if (!row?.currentContext || !parsed.success || parsed.data.anchorMessageId !== row.anchorMessageId) {
      return failure("not_found", retriesLeft(), "Surface not found in this thread.");
    }
    const surface = parsed.data;
    if ("closed" in surface && surface.closed) return failure("not_found", retriesLeft(), "Surface is closed.");
    if (surface.revision !== expectedRevision) {
      return failure("revision_conflict", retriesLeft(), `The current surface revision is ${surface.revision}.`);
    }
    return surface;
  }

  async function update(toolCallId: string, raw: unknown, native = false) {
    if (!active.has(toolCallId)) return failure("run_unavailable", 0, "Rich UI is unavailable in this run.");
    const request = native ? parseUiArguments(nativeUpdateInput, raw) : parseUiArguments(UiUpdateInputSchema, raw);
    if (!request.success) return invalid(request.error, true);
    const surface = await target(request.data, A2uiSurfaceSchema);
    if ("code" in surface) return surface;
    const previous = readA2uiSurfaceInput(surface);
    if (!previous) return failure("not_found", retriesLeft(), "Surface not found in this thread.");
    const fields = { ...surface, revision: surface.revision + 1, mutationToolCallId: toolCallId };
    if ("input" in request.data) return validateAndStage(toolCallId, request.data.input, { ...fields, width: request.data.input.width });
    const { componentUpdates, data, dataUpdates: changes, summary = previous.summary } = request.data;
    let components = request.data.components ?? ("components" in previous ? previous.components : undefined);
    if (componentUpdates) {
      if (!components) return failure("invalid_arguments", retriesLeft(), "Component updates require a composed surface.");
      const byId = new Map(components.map((component) => [component.id, component]));
      if (byId.size !== components.length) return failure("invalid_arguments", retriesLeft(), "Use unique component IDs.");
      for (const change of componentUpdates) {
        if (change.op === "set") byId.set(change.component.id, change.component);
        else if (!byId.delete(change.id)) return failure("invalid_arguments", retriesLeft(), "Remove an existing component ID.");
      }
      components = [...byId.values()];
    }
    if (!components && changes?.some(({ path }) => path !== "/data" && !path.startsWith("/data/"))) {
      return failure("invalid_arguments", retriesLeft(), "Template data paths must start at /data.");
    }
    const previousModel = a2uiPayload(previous).data;
    const base = data === undefined ? previousModel : components ? data : { data };
    const model = changes ? applyA2uiDataUpdates(base, changes) : base;
    if (!model) return failure("invalid_arguments", retriesLeft(), "Use existing containers and array indices, append to an array, and remove only existing entries.");
    const parsed = components ? UiShowCompositionInputSchema.safeParse({ components, data: model, summary, width: previous.width, theme: previous.theme })
      : UiShowTemplateInputSchema.safeParse({ ...previous, data: (model as Record<string, unknown>).data, summary });
    if (!parsed.success) return invalid(parsed.error, true);
    // Stored A2UI operations support writes. Materialize revisions that append or delete.
    const writes = changes?.flatMap((change) => change.op === undefined || change.op === "set" ? [change] : []);
    return validateAndStage(toolCallId, parsed.data, fields, writes && writes.length === changes?.length ? { base, changes: writes } : undefined);
  }

  async function closeSurface(toolCallId: string, raw: unknown) {
    if (!active.has(toolCallId)) return failure("run_unavailable", 0, "Rich UI is unavailable in this run.");
    const request = UiCloseInputSchema.safeParse(raw);
    if (!request.success) return invalid(request.error);
    const surface = await target(request.data, A2uiSurfaceSchema);
    if ("code" in surface) return surface;
    if (!readA2uiSurfaceInput(surface)) return failure("not_found", retriesLeft(), "Surface not found in this thread.");
    return stage(toolCallId, { ...surface, revision: surface.revision + 1, mutationToolCallId: toolCallId, closed: true,
      a2ui_operations: [{ version: "v0.9", deleteSurface: { surfaceId: surface.surfaceId } }] });
  }

  async function renderHtml(toolCallId: string, anchorMessageId: string, input: unknown) {
    if (!active.has(toolCallId)) return failure("run_unavailable", 0, "Rich UI is unavailable in this run.");
    const parsed = HtmlRenderInputSchema.safeParse(input);
    if (!parsed.success) return invalid(parsed.error);
    const { html, summary, replace, ...htmlPage } = parsed.data;
    if (!replace && opened >= A2UI_MAX_SURFACES) return failure("surface_limit", 0, SURFACE_LIMIT_MESSAGE);
    if (holdsCredential(html) || holdsCredential(summary) || holdsCredential(htmlPage.title)) {
      const line = html.split("\n").findIndex(holdsCredential) + 1;
      return failure("invalid_arguments", retriesLeft(), line
        ? `Line ${line} of the page looks like it holds a credential. Remove or rename it.` : "Remove sensitive values from the page.");
    }
    if (!pages) return failure("storage_unavailable", retriesLeft(), "Page storage is unavailable.");
    const { store, botId, runId, signal } = pages;
    signal.throwIfAborted();
    const previous = replace && await target(replace, HtmlPageSurfaceSchema);
    if (previous && "code" in previous) return previous;
    if (previous) {
      const page = await getArtifact(db, userId, previous.htmlPage.artifactId ?? previous.surfaceId);
      if (!page || page.botId !== botId || page.sourceThreadId !== threadId || page.mediaType !== "text/html" ||
        !page.operationKey.startsWith(HTML_PAGE_OPERATION_PREFIX)) return failure("not_found", retriesLeft(), "Page not found in this thread.");
    }
    const surfaceId = previous?.surfaceId ?? active.get(toolCallId) ?? crypto.randomUUID();
    const artifactId = previous ? crypto.randomUUID() : surfaceId;
    const bytes = Buffer.from(html);
    const maxBytes = Math.min(HTML_RENDER_MAX_BYTES, pages.maxBytes);
    if (bytes.length > maxBytes) return failure("invalid_arguments", retriesLeft(), `The page exceeds the ${maxBytes}-byte storage limit.`);
    try {
      const { input: artifact } = await stageArtifactVersion(store, {
        id: artifactId, userId, botId, channelId: null, operationKey: `${HTML_PAGE_OPERATION_PREFIX}${threadId}:${runId}:${toolCallId}`,
        name: `page-${surfaceId}.html`, source: { threadId, runId, toolCallId }, signal,
        bytes: (async function* () { yield bytes; })(),
      }, maxBytes);
      return stage(toolCallId, previous
        ? { ...previous, summary, htmlPage: { ...htmlPage, artifactId }, revision: previous.revision + 1, mutationToolCallId: toolCallId }
        : { surfaceId, toolCallId, anchorMessageId, botName, summary, htmlPage, revision: 1 }, artifact);
    } catch (error) {
      if (!(error instanceof ArtifactError)) throw error;
      return failure("storage_unavailable", retriesLeft(), "Page storage is unavailable.");
    }
  }

  function take(toolCallId: string, success: boolean) {
    if (active.delete(toolCallId)) failures = success ? 0 : failures + 1;
    const entry = staged.get(toolCallId);
    staged.delete(toolCallId);
    if (!entry) return;
    if (!success && entry.created) opened--;
    const { surface, artifact } = entry;
    const frame: ActivitySnapshotEvent = {
      type: EventType.ACTIVITY_SNAPSHOT, activityType: A2UI_ACTIVITY, messageId: surface.surfaceId, content: surface, replace: true,
    };
    return { frame, artifact };
  }

  async function discard(artifact: ArtifactVersionInput, checkCommit: boolean) {
    if (!pages) return;
    if (checkCommit) {
      // A connection may drop after COMMIT. Keep the blob if the row exists or the outcome is unknown.
      try {
        const saved = await getArtifactByOperation(db, userId, artifact.operationKey);
        if (saved?.storageKey === artifact.storageKey) return;
      }
      catch { return; }
    }
    await discardStagedArtifacts(pages.store, [{ input: artifact }]);
  }

  async function close() {
    await Promise.all([...staged.values()].map(({ artifact }) => artifact && discard(artifact, false)));
    staged.clear();
  }

  const canPreview = () => failures < A2UI_MAX_ATTEMPTS && opened < A2UI_MAX_SURFACES;
  return { begin, show, update, closeSurface, renderHtml, take, discard, close, canPreview };
}


import { EventType } from "@ag-ui/core";
import { A2UI_ACTIVITY, A2UI_CATALOG, A2UI_MAX_BYTES, A2UI_MAX_SURFACES, A2uiSurfaceSchema, A2uiThemeSchema, a2uiBytes, readA2uiSurfaceInput, type A2uiSurface } from "@ownbot/contracts";
import { z } from "zod";

const remoteId = z.string().min(1).max(256).regex(/^[^\p{Cc}\p{Surrogate}]+$/u);
const version = z.enum(["v0.9", "v0.9.1"]);
const create = z.object({ version, createSurface: z.object({ surfaceId: remoteId, catalogId: z.string(), theme: A2uiThemeSchema.optional() }).strict() }).strict();
const components = z.object({
  version, updateComponents: z.object({ surfaceId: remoteId, components: z.array(z.unknown()) }).strict(),
}).strict();
const data = z.object({
  version, updateDataModel: z.object({
    surfaceId: remoteId, path: z.string().default("/"), value: z.unknown().refine((value) => value !== undefined),
  }).strict(),
}).strict();
const envelope = z.object({
  a2ui_operations: z.tuple([create, components]).rest(data), summary: z.string().optional(), width: A2uiSurfaceSchema.shape.width,
}).strict();
const appendOperation = z.union([create, components, data]);
const emptyA2aBaseline = z.object({ operations: z.tuple([]) }).strict();
const patch = z.array(z.object({
  op: z.literal("add"),
  path: z.enum(["/operations/-", "/a2ui_operations/-"]),
  value: appendOperation,
}).strict()).min(1).max(128);
type Operation = z.infer<typeof appendOperation>;
type Baseline = {
  path: z.infer<typeof patch>[number]["path"];
  operations: Operation[];
  summary?: string;
  width?: A2uiSurface["width"];
  painted?: boolean;
};
type NativeRead =
  | { unchanged: true }
  | { reason: string }
  | { remoteSurfaceId: string; input: NonNullable<ReturnType<typeof readA2uiSurfaceInput>>; committed(): void };

export function isNativeA2uiActivity(frame: unknown): frame is {
  type: EventType.ACTIVITY_SNAPSHOT | EventType.ACTIVITY_DELTA;
  activityType: typeof A2UI_ACTIVITY;
  messageId?: unknown;
  replace?: unknown;
  content?: unknown;
  patch?: unknown;
} {
  if (!frame || typeof frame !== "object" || !("activityType" in frame) || !("type" in frame)) return false;
  return frame.activityType === A2UI_ACTIVITY &&
    (frame.type === EventType.ACTIVITY_SNAPSHOT || frame.type === EventType.ACTIVITY_DELTA);
}

function snapshotContent(operations: Operation[], { summary, width }: Baseline) {
  return { a2ui_operations: operations, summary, width };
}

/** Stage only append operations. The executor commits a baseline after the governed paint. */
export function createNativeA2uiStream() {
  const baselines = new Map<string, Baseline>();
  type Header = Parameters<typeof readNativeA2uiActivity>[1];
  return (frame: unknown, header: Header): NativeRead => {
    if (!isNativeA2uiActivity(frame) || typeof frame.messageId !== "string" ||
      !remoteId.safeParse(frame.messageId).success) return { reason: "invalid_snapshot" } as const;
    const messageId = frame.messageId;
    const previous = baselines.get(messageId);
    if (!previous && baselines.size >= A2UI_MAX_SURFACES) return { reason: "run_limit" } as const;
    if (frame.type === EventType.ACTIVITY_SNAPSHOT) {
      if (frame.replace === false && previous) return { unchanged: true } as const;
      if (frame.replace === false && emptyA2aBaseline.safeParse(frame.content).success) {
        baselines.set(messageId, { path: "/operations/-", operations: [] });
        return { unchanged: true } as const;
      }
      const snapshot = { ...frame, replace: frame.replace === false ? true : frame.replace };
      const result = readNativeA2uiActivity(snapshot, header);
      if (!result.input) return result;
      const content = envelope.parse(frame.content);
      const oldCreation = previous?.operations[0];
      if (oldCreation && "createSurface" in oldCreation && oldCreation.createSurface.surfaceId !== result.remoteSurfaceId) {
        return { reason: "invalid_snapshot" } as const;
      }
      return { ...result, committed: () => {
        baselines.set(messageId, {
          path: "/a2ui_operations/-", operations: content.a2ui_operations, summary: content.summary, width: content.width, painted: true,
        });
      } };
    }

    if (!previous) return { reason: "missing_baseline" } as const;
    const parsed = patch.safeParse(frame.patch);
    if (!parsed.success || parsed.data.some(({ path }) => path !== previous.path)) {
      return { reason: "invalid_patch" } as const;
    }
    const operations = [...previous.operations, ...parsed.data.map(({ value }) => value)];
    const [creation, ...updates] = operations;
    if (!creation || !("createSurface" in creation) || operations.length > 128 ||
      updates.some((operation) =>
        "createSurface" in operation ||
        ("updateComponents" in operation ? operation.updateComponents : operation.updateDataModel).surfaceId !== creation.createSurface.surfaceId)) {
      return { reason: "invalid_patch" } as const;
    }
    if (creation.createSurface.catalogId !== A2UI_CATALOG) return { reason: "unsupported_catalog" } as const;
    try {
      if (a2uiBytes(operations) > A2UI_MAX_BYTES) return { reason: "too_large" } as const;
    } catch {
      return { reason: "invalid_patch" } as const;
    }
    const componentUpdate = updates.filter((operation) => "updateComponents" in operation).at(-1);
    const modelUpdates = updates.filter((operation) => "updateDataModel" in operation);
    const next = { ...previous, operations };
    if (!componentUpdate) {
      baselines.set(messageId, next);
      return { unchanged: true } as const;
    }
    const result = readNativeA2uiActivity({
      ...frame, type: EventType.ACTIVITY_SNAPSHOT, replace: true,
      content: snapshotContent([creation, componentUpdate, ...modelUpdates], previous),
    }, header);
    if (!result.input) {
      if (result.reason === "invalid_surface" && !previous.painted && modelUpdates.length === 0) {
        baselines.set(messageId, next);
        return { unchanged: true } as const;
      }
      return result;
    }
    return { ...result, committed: () => baselines.set(messageId, { ...next, painted: true }) };
  };
}

export function readNativeA2uiActivity(
  frame: unknown, header: Pick<A2uiSurface, "surfaceId" | "anchorMessageId" | "toolCallId" | "botName">,
) {
  if (!isNativeA2uiActivity(frame) || frame.type !== EventType.ACTIVITY_SNAPSHOT ||
    (frame.replace !== undefined && frame.replace !== true) || !remoteId.safeParse(frame.messageId).success ||
    !frame.content || typeof frame.content !== "object") return { reason: "invalid_snapshot" } as const;
  try {
    if (a2uiBytes(frame.content) > A2UI_MAX_BYTES) return { reason: "too_large" } as const;
  } catch {
    // Deeply nested JSON can exceed the serializer's stack before reaching the byte limit.
    return { reason: "invalid_snapshot" } as const;
  }
  const parsed = envelope.safeParse(frame.content);
  if (!parsed.success) return { reason: "invalid_snapshot" } as const;
  const [creation, componentList, ...models] = parsed.data.a2ui_operations;
  const { surfaceId: remoteSurfaceId, catalogId, theme } = creation.createSurface;
  if (catalogId !== A2UI_CATALOG) return { reason: "unsupported_catalog" } as const;
  if ([componentList.updateComponents, ...models.map(({ updateDataModel }) => updateDataModel)]
    .some(({ surfaceId }) => surfaceId !== remoteSurfaceId)) return { reason: "invalid_snapshot" } as const;

  // A snapshot contains a complete component tree. A display-only surface may omit its model.
  const { surfaceId } = header;
  const firstModel = models[0]?.updateDataModel;
  const hasRootModel = firstModel?.path === "/";
  const surface: A2uiSurface = {
    ...header, revision: 1, catalogId, catalogRevision: 1, schemaVersion: "0.9.1",
    summary: parsed.data.summary ?? "Interactive content",
    ...(parsed.data.width ? { width: parsed.data.width } : {}),
    a2ui_operations: [
      { version: "v0.9", createSurface: { surfaceId, catalogId, ...(theme ? { theme } : {}) } },
      { version: "v0.9", updateComponents: { ...componentList.updateComponents, surfaceId } },
      { version: "v0.9", updateDataModel: { surfaceId, path: "/", value: hasRootModel ? firstModel.value : {} } },
      ...models.slice(hasRootModel ? 1 : 0).map(({ updateDataModel }) => ({ version: "v0.9", updateDataModel: { ...updateDataModel, surfaceId } })),
    ],
  };
  try {
    if (a2uiBytes(surface) > A2UI_MAX_BYTES) return { reason: "too_large" } as const;
  } catch {
    return { reason: "invalid_snapshot" } as const;
  }
  const input = readA2uiSurfaceInput(surface);
  return input ? { remoteSurfaceId, input } : { reason: "invalid_surface" } as const;
}

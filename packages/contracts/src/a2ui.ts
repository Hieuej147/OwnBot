import { z } from "zod";
import { ATTACHMENTS_MAX_COUNT } from "./artifacts.ts";
import { ownBotCatalogId, TOOL_CALL } from "./tool-catalog.ts";
import {
  A2UI_MAX_BYTES, A2UI_MAX_FUNCTIONS, a2uiLocalAction, a2uiValueCall, binding, countA2uiCalls, evaluateA2uiValue, hasDataKey,
  invalidA2uiText as invalidText, invalidIdentifier, isA2uiCall, pointer, pointerSegments, readPointer, safeModelValue,
  applyA2uiLocalAction, setA2uiModelValue, unsafeKey, type A2uiLocalAction,
} from "./a2ui-functions.ts";
import { VisualMediaKindSchema, VISUAL_MEDIA_LIMITS, visualMediaUrl } from "./visual-media.ts";
import { holdsCredential, redactCliOutput } from "./step-label.ts";

export { A2UI_MAX_BYTES, A2UI_MAX_FUNCTION_DEPTH, A2UI_MAX_FUNCTIONS, applyA2uiLocalAction, evaluateA2uiValue, type A2uiLocalAction } from "./a2ui-functions.ts";

export const UI_SHOW_TOOL = "ui_show";
export const UI_UPDATE_TOOL = "ui_update";
export const UI_CLOSE_TOOL = "ui_close";
export const HTML_RENDER_TOOL = "html_render";
export const A2UI_ACTIVITY = "a2ui-surface";
export const A2UI_PREVIEW_ACTIVITY = "ownbot.surface-preview";
export const A2UI_DISPLAY_ACTIVITY = "ownbot.surface";
export const A2UI_PART_NAME = `agui-activity/${A2UI_DISPLAY_ACTIVITY}`;
export const A2UI_CATALOG = "urn:ownbot:a2ui:chat";
export const UI_SHOW_ARGUMENT_MAX_BYTES = A2UI_MAX_BYTES + 8 * 1024;
export const HTML_RENDER_MAX_CHARS = 512_000;
export const HTML_RENDER_MAX_BYTES = 3 * HTML_RENDER_MAX_CHARS;
// JSON escapes can take six bytes per UTF-16 code unit. Leave room for the tool envelope.
export const HTML_RENDER_ARGUMENT_MAX_BYTES = 6 * HTML_RENDER_MAX_CHARS + 8 * 1024;
export const HTML_PAGE_OPERATION_PREFIX = "html-page:";
export const HTML_PAGE_MIN_HEIGHT = 80;
export const HTML_PAGE_MAX_HEIGHT = 2000;
export const HTML_PAGE_REPLY_MAX_CHARS = 2000;
export const CUSTOM_VALUE_MAX_BYTES = 8 * 1024;
const CUSTOM_MAX_HTML_BYTES = 64 * 1024;
const CUSTOM_MAX_INSTANCES = 8;
export const A2UI_MAX_ATTEMPTS = 3;
// A safety net against tool loops; real answers need a few visuals.
export const A2UI_MAX_SURFACES = 24;
const MAX_ROWS = 1000;
const MAX_POINTS = 5000;
const MAX_SERIES = 12;
const MAX_COLUMNS = 12;

const text = (max: number) => z.string().trim().min(1).max(max)
  .refine((value) => !invalidText.test(value), "Use valid Unicode text without null characters.");
const title = text(160);
const pageFields = { title, height: z.number().int().min(HTML_PAGE_MIN_HEIGHT).max(HTML_PAGE_MAX_HEIGHT).optional() };
const pageSource = z.string().min(1).max(HTML_RENDER_MAX_CHARS).refine((value) => !invalidText.test(value), "Use valid Unicode HTML without null characters.");
const customHtml = pageSource.refine((value) => new TextEncoder().encode(value).length <= CUSTOM_MAX_HTML_BYTES, "Custom HTML exceeds 64 KiB.")
  .refine((value) => value.trim() !== "" && !holdsCredential(value), "Use nonempty HTML without credentials.");
const detail = text(1000);
const summary = text(1000);
const uuid = z.string().uuid();
const width = z.enum(["normal", "wide", "full"]).optional();
const hexColor = z.string().regex(/^#[0-9a-fA-F]{6}$/);
export const A2uiThemeSchema = z.object({ primaryColor: hexColor }).strict();
const theme = A2uiThemeSchema.optional();
const accent = { color: hexColor.optional() };
const htmlPageFields = { ...pageFields, width };
const tableCell = z.string().refine((value) => value.trim().length <= 1000 && !invalidText.test(value),
  "Use at most 1,000 characters of valid Unicode text without null characters.");

export function htmlPageArtifactIds(html: string): string[] {
  const ids = new Set<string>();
  for (const [, id] of html.matchAll(/\bartifact:([\da-f]{8}(?:-[\da-f]{4}){3}-[\da-f]{12})(?![\w-])/gi)) {
    if (id && uuid.safeParse(id).success) ids.add(id.toLowerCase());
    if (ids.size === ATTACHMENTS_MAX_COUNT) break;
  }
  return [...ids];
}
export const RichUiLinkUrlSchema = z.string().max(2048).refine((value) => {
  if (!/^https?:\/\//i.test(value) || /[\s\\\p{Cc}\p{Surrogate}]/u.test(value)) return false;
  try {
    const url = new URL(value);
    return !!url.hostname && !url.username && !url.password && !value.slice(value.indexOf("//") + 2).split(/[/?#]/, 1)[0]?.includes("@");
  } catch {
    return false;
  }
}, "Use an HTTP(S) URL without credentials.");

export const HtmlPageMessageSchema = z.discriminatedUnion("type", [
  z.object({ type: z.literal("height"), height: z.number().finite() }).strict(),
  z.object({ type: z.literal("link"), url: RichUiLinkUrlSchema }).strict(),
  z.object({ type: z.literal("suggest-reply"), text: z.string().min(1).max(HTML_PAGE_REPLY_MAX_CHARS)
    .refine((value) => value.trim() !== "" && !invalidText.test(value), "Use nonempty, valid Unicode text.") }).strict(),
]);

const link = z.object({ label: title, url: RichUiLinkUrlSchema }).strict();
const image = z.union([
  z.object({ alt: title, artifactId: uuid }).strict(),
  z.object({ alt: title, url: RichUiLinkUrlSchema }).strict(),
]);
const media = { image: image.optional(), link: link.optional() };
const comparison = z.object({
  title,
  // Header of the row-label column, such as "Laptop" or "Item".
  labelColumn: title.optional(),
  columns: z.array(title).min(1).max(MAX_COLUMNS),
  items: z.array(z.object({ label: title, values: z.array(tableCell).min(1).max(MAX_COLUMNS), ...media }).strict()).min(1).max(MAX_ROWS),
}).strict();
/** Table headers for a comparison: the row-label header, which may be blank, then the value columns. */
export function comparisonColumns({ labelColumn, columns }: { labelColumn?: string; columns: string[] }) {
  return [labelColumn ?? "", ...columns];
}

const number = z.number().finite();
const chartPoints = z.array(z.object({ label: title, values: z.array(number).min(1).max(MAX_SERIES) }).strict()).min(1).max(MAX_POINTS);
const chart = z.discriminatedUnion("kind", [
  z.object({
    title, kind: z.enum(["bar", "stackedBar", "horizontalBar", "line", "area", "stackedArea"]), unit: title.optional(),
    series: z.array(title).min(1).max(MAX_SERIES),
    points: chartPoints,
  }).strict(),
  z.object({
    title, kind: z.literal("pie"), unit: title.optional(),
    slices: z.array(z.object({ label: title, value: number.nonnegative() }).strict()).min(1).max(MAX_POINTS),
  }).strict(),
  z.object({
    title, kind: z.literal("scatter"), xLabel: title.optional(), yLabel: title.optional(),
    series: z.array(z.object({ label: title, points: z.array(z.object({ x: number, y: number }).strict()).min(1).max(MAX_POINTS) }).strict()).min(1).max(MAX_SERIES),
  }).strict(),
  z.object({
    title, kind: z.literal("combo"), unit: title.optional(), secondaryUnit: title.optional(),
    series: z.array(z.object({ label: title, kind: z.enum(["bar", "line"]), axis: z.enum(["primary", "secondary"]).optional() }).strict()).min(1).max(MAX_SERIES),
    points: chartPoints,
  }).strict(),
]);
const stats = z.object({
  title,
  ...media,
  items: z.array(z.object({
    label: title, value: title, detail: detail.optional(),
    change: z.object({ value: title, direction: z.enum(["up", "down", "flat"]), tone: z.enum(["good", "bad", "neutral"]) }).strict().optional(),
    trend: z.array(number).min(2).max(60).optional(),
  }).strict()).min(1).max(24),
}).strict();
const itinerary = z.object({
  title,
  stops: z.array(z.object({ time: title, label: title, detail: detail.optional(), ...media }).strict()).min(1).max(200),
}).strict();

const flowId = z.string().regex(/^[a-zA-Z0-9_-]{1,64}$/);
const flow = z.object({
  title,
  direction: z.enum(["top-down", "left-to-right"]).optional(),
  nodes: z.array(z.object({
    id: flowId, label: text(80), kind: text(40).optional(), group: text(40).optional(),
  }).strict()).min(1).max(24),
  edges: z.array(z.object({ from: flowId, to: flowId, label: text(80).optional() }).strict()).max(48),
}).strict();
export type A2uiFlow = z.infer<typeof flow>;

function checkFlow({ nodes, edges }: A2uiFlow, context: z.RefinementCtx) {
  const ids = new Set<string>();
  nodes.forEach(({ id }, index) => {
    if (ids.has(id)) context.addIssue({ code: "custom", path: ["nodes", index, "id"], message: "Use unique node IDs." });
    ids.add(id);
  });
  edges.forEach(({ from, to }, index) => {
    for (const [key, id] of [["from", from], ["to", to]] as const) {
      if (!ids.has(id)) context.addIssue({ code: "custom", path: ["edges", index, key], message: "Reference a diagram node." });
    }
  });
}

/** Only closed, valid nodes and edges with two visible endpoints enter a preview. */
export function partialA2uiFlow(value: unknown): A2uiFlow | undefined {
  if (!value || typeof value !== "object" || !("nodes" in value) || !Array.isArray(value.nodes)) return;
  const ids = new Set<string>();
  const visible = value.nodes.slice(0, 24).flatMap((node: unknown) => {
    const parsed = flow.shape.nodes.element.safeParse(node);
    if (!parsed.success || ids.has(parsed.data.id)) return [];
    ids.add(parsed.data.id);
    return [parsed.data];
  });
  const edges = "edges" in value && Array.isArray(value.edges) ? value.edges.slice(0, 48).flatMap((edge: unknown) => {
    const parsed = flow.shape.edges.element.safeParse(edge);
    return parsed.success && ids.has(parsed.data.from) && ids.has(parsed.data.to) ? [parsed.data] : [];
  }) : [];
  return flow.safeParse({ ...value, nodes: visible, edges }).data;
}

const flowData = flow.superRefine(checkFlow);
const galleryFields = { alt: title, caption: detail, source: link.optional() };
const galleryImage = z.union([
  z.object({ ...galleryFields, artifactId: uuid }).strict(),
  z.object({ ...galleryFields, url: RichUiLinkUrlSchema }).strict(),
]);
const imageGallery = z.object({ title, items: z.array(galleryImage).min(1).max(10) }).strict();
export type A2uiImageGallery = z.infer<typeof imageGallery>;

function partialGallery(value: unknown) {
  if (!value || typeof value !== "object" || !("items" in value) || !Array.isArray(value.items)) return;
  const items = value.items.slice(0, 10).flatMap((item: unknown) => {
    const parsed = galleryImage.safeParse(item);
    return parsed.success ? [parsed.data] : [];
  });
  return imageGallery.safeParse({ ...value, items }).data;
}

function galleryPreviewText(data: A2uiImageGallery): string {
  const captions = data.items.map(({ alt, caption }) => `${alt} — ${caption}`.slice(0, 360).replace(/[\uD800-\uDBFF]$/u, ""));
  return [data.title, ...captions].join("\n");
}

export const a2uiCatalog = {
  comparison: { component: "OwnBotComparison", data: comparison },
  chart: { component: "OwnBotChart", data: chart },
  stats: { component: "OwnBotStats", data: stats },
  itinerary: { component: "OwnBotItinerary", data: itinerary },
  flow: { component: "OwnBotFlow", data: flowData },
} as const;

function template<T extends keyof typeof a2uiCatalog, D extends z.ZodTypeAny>(name: T, data: D) {
  return z.object({ template: z.literal(name), data, summary, width, theme }).strict();
}

const uiShowInput = z.discriminatedUnion("template", [
  template("comparison", comparison), template("chart", chart),
  template("stats", stats), template("itinerary", itinerary), template("flow", flow),
]);

function checkComparisonDimensions({ columns, items }: z.infer<typeof comparison>, context: z.RefinementCtx) {
  items.forEach((item, index) => {
    if (item.values.length !== columns.length) context.addIssue({
      code: "custom", path: ["items", index, "values"], message: "Provide one value per column.",
    });
  });
}

function checkChartDimensions(data: z.infer<typeof chart>, context: z.RefinementCtx) {
  if (data.kind === "scatter" && data.series.reduce((total, entry) => total + entry.points.length, 0) > MAX_POINTS) {
    context.addIssue({ code: "custom", path: ["series"], message: "Provide at most 5,000 points across all series." });
  }
  if ("points" in data) data.points.forEach((point, index) => {
    if (point.values.length !== data.series.length) context.addIssue({
      code: "custom", path: ["points", index, "values"], message: "Provide one value per series.",
    });
  });
}

function checkDimensions(input: z.infer<typeof uiShowInput>, context: z.RefinementCtx) {
  const nested = { path: context.path, addIssue: (issue: z.IssueData) => context.addIssue({ ...issue, path: ["data", ...(issue.path ?? [])] }) };
  if (input.template === "comparison") checkComparisonDimensions(input.data, nested);
  if (input.template === "chart") checkChartDimensions(input.data, nested);
  if (input.template === "flow") checkFlow(input.data, nested);
}

export const UiShowTemplateInputSchema = uiShowInput.superRefine(checkDimensions);
const [cartesian, pie, scatter, combo] = chart.options;
const previewChart = z.discriminatedUnion("kind", [
  cartesian.extend({ points: cartesian.shape.points.min(0) }),
  pie.extend({ slices: pie.shape.slices.min(0) }),
  scatter.extend({ series: scatter.shape.series.min(0) }),
  combo.extend({ points: chartPoints.min(0) }),
]);
export const UiShowPreviewInputSchema = z.discriminatedUnion("template", [
  template("comparison", comparison.extend({ items: comparison.shape.items.min(0) })),
  template("chart", previewChart),
  template("stats", stats.extend({ items: stats.shape.items.min(0) })),
  template("itinerary", itinerary.extend({ stops: itinerary.shape.stops.min(0) })),
  template("flow", flow),
]).superRefine(checkDimensions);

export type UiShowTemplateInput = z.infer<typeof UiShowTemplateInputSchema>;

const MAX_COMPONENTS = 300;
const MAX_DEPTH = 12;
const componentId = z.string().min(1).refine((value) => !invalidIdentifier.test(value), "Use a component ID without control characters.");
const childList = z.union([
  z.array(componentId).max(MAX_COMPONENTS),
  z.object({ componentId, path: pointer }).strict(),
]);
const spacing = z.enum(["none", "small", "medium", "large"]);
const gridSpan = z.number().int().min(1).max(6);
const gridPlacement = z.object({ componentId, colSpan: gridSpan.optional(), rowSpan: gridSpan.optional() }).strict();
const gridChildren = z.union([z.array(z.union([componentId, gridPlacement])).max(MAX_COMPONENTS), childList.options[1]]);
const layout = {
  justify: z.enum(["start", "center", "end", "spaceBetween", "spaceAround", "spaceEvenly"]).optional(),
  align: z.enum(["start", "center", "end", "stretch"]).optional(),
  gap: spacing.optional(), wrap: z.boolean().optional(),
};
const tab = z.object({ title, child: componentId }).strict();
const tabs = z.array(tab).min(1).max(MAX_COMPONENTS);
const dynamic = <Schema extends z.ZodTypeAny>(schema: Schema) => z.union([schema, binding]);
const computed = <Schema extends z.ZodTypeAny>(schema: Schema) => z.union([schema, binding, a2uiValueCall]);
const tableData = comparison.superRefine(checkComparisonDimensions);
const chartData = chart.superRefine(checkChartDimensions);
const nodeText = text(4_000);
const blankDisplay = z.literal("");
const codeText = z.string().min(1).max(16_000).refine((value) => !invalidText.test(value), "Use valid Unicode text without null characters.");
const steps = z.array(z.object({ label: title, time: title.optional(), detail: detail.optional(),
  status: z.enum(["done", "current", "todo"]) }).strict()).min(1).max(200);
const progressValue = number.min(0).max(100);
const actionName = z.string().regex(/^[a-zA-Z][a-zA-Z0-9_-]{0,63}$/, "Use a named action with letters, digits, underscores, or hyphens.");
const formPath = pointer.refine((value) => value.startsWith("/"), "Use an absolute data model path.");
const formBinding = z.object({ path: formPath }).strict();
const formText = z.string().max(4000).refine((value) => !invalidText.test(value), "Use valid Unicode text without null characters.");
const choiceValue = z.array(text(160)).max(50);
const formScalar = z.union([formText, number, z.boolean(), z.null()]);
const standardActionValue = z.union([formScalar, z.array(formScalar).max(50)]);
type JsonValue = null | boolean | number | string | JsonValue[] | { [key: string]: JsonValue };
const jsonValue = z.custom<JsonValue>((value) => safeModelValue(value), "Use JSON data with safe keys and at most 12 nested containers.");
export const CustomValueSchema = jsonValue.refine((value) => a2uiBytes(value) <= CUSTOM_VALUE_MAX_BYTES, "Custom values must fit in 8 KiB.")
  .refine((value) => !hasSensitiveJson(value), "Use a non-sensitive value.");
const actionValue = z.union([standardActionValue, CustomValueSchema]);
const actionKey = z.string().regex(/^[a-zA-Z][a-zA-Z0-9_-]{0,63}$/).refine((key) => !unsafeKey(key));
const actionContext = <Value extends z.ZodTypeAny>(value: Value) => z.record(actionKey, value)
  .refine((entries) => Object.keys(entries).length <= 24, "Use at most 24 context entries.");
const eventAction = z.object({ event: z.object({ name: actionName, context: actionContext(dynamic(standardActionValue)).optional() }).strict() }).strict();
const localAction = z.object({ functionCall: a2uiLocalAction }).strict();
const buttonAction = z.union([eventAction, localAction]);
const resolvedEvent = z.object({ event: z.object({ name: actionName, context: actionContext(actionValue).optional() }).strict() }).strict();
const resolvedAction = z.union([resolvedEvent, localAction]);
const formLabel = { label: title };
const boundForm = { label: dynamic(title), value: formBinding };
const optionalFormLabel = { label: title.optional() };
const boundOptionalForm = { label: dynamic(title).optional(), value: formBinding };
const options = z.array(z.object({ label: title, value: text(160) }).strict()).min(1).max(50);
export const A2UI_ACTION_MAX_BYTES = 32 * 1024;
const actionComponentId = componentId.refine((id) => id.length <= 160, "Use a component ID of at most 160 characters.");
export const A2uiActionRequestSchema = z.object({
  revision: z.number().int().positive().safe(),
  componentId: actionComponentId,
  actionId: actionName,
  values: actionContext(actionValue),
  idempotencyKey: uuid,
}).strict().refine((value) => a2uiBytes(value) <= A2UI_ACTION_MAX_BYTES, "The form submission exceeds 32 KiB.");
export const A2uiActionResponseSchema = z.object({ runId: uuid }).strict();
export type A2uiActionRequest = z.infer<typeof A2uiActionRequestSchema>;

const a2uiActionMessage = z.object({
  type: z.literal("a2ui_action"),
  surfaceId: uuid,
  revision: z.number().int().positive().safe(),
  componentId: actionComponentId,
  action: actionName,
  label: nodeText,
  context: actionContext(actionValue),
}).strict();

export const A2UI_ACTION_MESSAGE_PREFIX = '{"type":"a2ui_action",';

/** Read the label from the serialized user turn written when an A2UI action is submitted. */
export function readA2uiActionLabel(text: string): string | null {
  if (!text.startsWith(A2UI_ACTION_MESSAGE_PREFIX)) return null;
  try {
    const message = a2uiActionMessage.safeParse(JSON.parse(text));
    return message.success ? message.data.label : null;
  } catch {
    return null;
  }
}

export const A2uiWireSurfaceIdSchema = z.string().min(1).max(256).regex(/^[^\p{Cc}\p{Surrogate}]+$/u)
  .refine((id) => redactCliOutput(id) === id, "Use an opaque surface ID without sensitive values.");
export const A2uiUserActionSchema = z.object({
  name: actionName,
  surfaceId: A2uiWireSurfaceIdSchema,
  sourceComponentId: actionComponentId,
  context: actionContext(actionValue),
  timestamp: z.string().datetime(),
}).strict();
export type A2uiUserAction = z.infer<typeof A2uiUserActionSchema>;

// Derive the wire declaration from the same literal prop schemas used after binding resolution.
function declareComponent<Name extends string, Props extends z.ZodRawShape, Wire extends z.ZodRawShape>(
  name: Name, props: Props, bindings: Wire,
) {
  const fields = { id: componentId, component: z.literal(name), weight: z.number().int().min(1).max(12).optional(), ...props };
  const resolved = z.object(fields).strict();
  return { resolved, wire: resolved.extend(bindings) };
}

const mediaSource = { url: RichUiLinkUrlSchema.optional(), artifactId: uuid.optional() };
const mediaSourceBindings = { url: dynamic(RichUiLinkUrlSchema).optional(), artifactId: dynamic(uuid).optional() };
const iconName = z.enum([
  "info", "star", "calendar", "chart", "map", "clock", "check", "warning", "error", "user", "users", "mail", "phone", "home",
  "search", "settings", "money", "cart", "package", "truck", "file", "folder", "link", "lock", "bell", "heart",
]);
const smallSize = z.enum(["sm", "md", "lg"]);
const avatarFields = {
  name: title, size: smallSize, shape: z.enum(["circle", "rounded", "square"]),
  status: z.enum(["online", "away", "busy", "offline"]).optional(), ...accent,
};
const avatar = z.object({ ...avatarFields, ...mediaSource }).strict().refine(({ url, artifactId }) => !(url && artifactId),
  "Provide at most one image source.");
const option = z.object({ value: title, label: title, icon: iconName.optional() }).strict();
const cardOption = option.extend({
  description: detail.optional(), imageUrl: RichUiLinkUrlSchema.optional(), artifactId: uuid.optional(),
}).refine(({ imageUrl, artifactId }) => !(imageUrl && artifactId), "Provide at most one image source.");
const overlay = { trigger: componentId, content: componentId };
const navItem = { label: title, url: RichUiLinkUrlSchema.optional(), ...accent };
function navigationItems<Props extends z.ZodRawShape, Action extends z.ZodTypeAny>(props: Props, action: Action, max: number) {
  return z.array(z.object({ ...props, url: navItem.url, action: action.optional() }).strict()
    .refine((item) => !(item.url && item.action), "Provide at most one URL or action.")).min(1).max(max);
}
const menuItem = { ...navItem, icon: iconName.optional(), description: detail.optional() };
const pageSize = z.number().int().min(1).max(MAX_ROWS).optional();

export const a2uiCompositionCatalog = {
  Column: declareComponent("Column", { children: childList, padding: spacing.optional(), ...layout }, {}),
  Row: declareComponent("Row", { children: childList, ...layout }, {}),
  Card: declareComponent("Card", { child: componentId, padding: spacing.optional(), background: hexColor.optional() }, {}),
  Grid: declareComponent("Grid", {
    columns: z.union([gridSpan, z.literal("auto")]), minItemWidth: z.enum(["small", "medium", "large"]).optional(),
    columnsNarrow: z.union([z.literal(1), z.literal(2)]).optional(), gap: spacing.optional(), children: gridChildren,
  }, {}),
  List: declareComponent("List", { children: childList, direction: z.enum(["vertical", "horizontal"]).optional(), pageSize }, {}),
  Text: declareComponent("Text", { text: nodeText.or(blankDisplay), variant: z.enum(["h1", "h2", "h3", "h4", "h5", "body", "caption"]).optional(), ...accent },
    { text: computed(nodeText) }),
  Divider: declareComponent("Divider", { axis: z.enum(["horizontal", "vertical"]).optional() }, {}),
  Image: declareComponent("Image", { alt: title.or(blankDisplay), ...mediaSource }, { alt: computed(title), ...mediaSourceBindings }),
  Video: declareComponent("Video", mediaSource, mediaSourceBindings),
  Model3D: declareComponent("Model3D", {
    ...mediaSource, alt: title.or(blankDisplay), autoRotate: z.boolean().optional(), cameraControls: z.boolean().optional(),
    background: hexColor.optional(), height: z.enum(["small", "medium", "large"]).optional(),
  }, { ...mediaSourceBindings, alt: computed(title) }),
  AudioPlayer: declareComponent("AudioPlayer", { ...mediaSource, description: detail.optional() },
    { ...mediaSourceBindings, description: computed(detail).optional() }),
  Icon: declareComponent("Icon", { name: iconName, ...accent }, {}),
  Tabs: declareComponent("Tabs", { tabs }, { tabs: tabs.element.extend({ title: dynamic(title) }).array().min(1).max(MAX_COMPONENTS) }),
  Link: declareComponent("Link", { ...link.shape, label: title.or(blankDisplay), ...accent }, { label: computed(title), url: dynamic(RichUiLinkUrlSchema) }),
  Table: declareComponent("Table", { data: tableData, pageSize }, { data: dynamic(tableData) }),
  Chart: declareComponent("Chart", { data: chartData }, { data: dynamic(chartData) }),
  Stats: declareComponent("Stats", { data: stats }, { data: dynamic(stats) }),
  Progress: declareComponent("Progress", { label: title.or(blankDisplay), value: progressValue, ...accent },
    { label: computed(title), value: computed(progressValue) }),
  Badge: declareComponent("Badge", { label: title.or(blankDisplay), ...accent }, { label: computed(title) }),
  Itinerary: declareComponent("Itinerary", { data: itinerary }, { data: dynamic(itinerary) }),
  Flow: declareComponent("Flow", { data: flowData }, { data: dynamic(flowData) }),
  ImageGallery: declareComponent("ImageGallery", { data: imageGallery }, { data: dynamic(imageGallery) }),
  Alert: declareComponent("Alert", { tone: z.enum(["info", "success", "warning", "error"]), title: title.optional(), text: nodeText.or(blankDisplay) },
    { title: computed(title).optional(), text: computed(nodeText) }),
  Steps: declareComponent("Steps", { items: steps }, { items: dynamic(steps) }),
  Collapsible: declareComponent("Collapsible", { title: title.or(blankDisplay), child: componentId, open: z.boolean().optional() }, { title: computed(title) }),
  Code: declareComponent("Code", { text: codeText.or(blankDisplay), language: title.optional() }, { text: computed(codeText), language: computed(title).optional() }),
  Custom: declareComponent("Custom", { ...pageFields, html: customHtml, data: jsonValue.optional(), value: CustomValueSchema.optional() }, {
    data: z.union([binding, jsonValue.refine((value) => !value || typeof value !== "object" || Array.isArray(value) ||
      !Object.hasOwn(value, "path") || Object.keys(value).length > 1, "Use a safe data binding.")]).optional(),
    value: formBinding.optional(),
  }),
  TextField: declareComponent("TextField", {
    ...formLabel, value: formText, variant: z.enum(["shortText", "longText", "number"]).optional(),
  }, boundForm),
  ChoicePicker: declareComponent("ChoicePicker", {
    ...optionalFormLabel, value: choiceValue, options, variant: z.enum(["mutuallyExclusive", "multipleSelection"]).optional(),
    displayStyle: z.enum(["checkbox", "chips"]).optional(), filterable: z.boolean().optional(),
  }, { ...boundOptionalForm, options: options.element.extend({ label: dynamic(title) }).array().min(1).max(50) }),
  CheckBox: declareComponent("CheckBox", { ...formLabel, value: z.boolean() }, boundForm),
  Slider: declareComponent("Slider", { ...optionalFormLabel, value: number, min: number.optional(), max: number }, boundOptionalForm),
  DateTimeInput: declareComponent("DateTimeInput", {
    ...optionalFormLabel, value: formText, enableDate: z.boolean().optional(), enableTime: z.boolean().optional(),
    min: formText.optional(), max: formText.optional(),
  }, { ...boundOptionalForm, min: dynamic(formText).optional(), max: dynamic(formText).optional() }),
  FollowUpChips: declareComponent("FollowUpChips", {
    items: z.array(z.object({ label: title, reply: text(HTML_PAGE_REPLY_MAX_CHARS) }).strict()).min(1).max(3),
  }, {}),
  Button: declareComponent("Button", {
    child: componentId, variant: z.enum(["primary", "default", "borderless"]).optional(), action: resolvedAction, ...accent,
  }, { action: buttonAction }),
  Toggle: declareComponent("Toggle", {
    ...optionalFormLabel, value: z.boolean(), variant: z.enum(["switch", "pill", "square", "button", "checkbox"]),
    size: smallSize, onIcon: iconName.optional(), offIcon: iconName.optional(), ...accent,
  }, boundOptionalForm),
  SegmentedControl: declareComponent("SegmentedControl", {
    options: z.array(option).min(2).max(6), value: title, variant: z.enum(["pill", "underline", "boxed"]), ...accent,
  }, { value: formBinding }),
  Rating: declareComponent("Rating", {
    value: number.min(0).max(10), max: z.number().int().min(1).max(10).optional(),
    shape: z.enum(["star", "heart", "circle", "thumb"]), allowHalf: z.boolean().optional(), readOnly: z.boolean().optional(), ...accent,
  }, { value: dynamic(number.min(0).max(10)) }),
  RadioCards: declareComponent("RadioCards", {
    options: z.array(cardOption).min(1).max(12), value: z.union([title.or(blankDisplay), z.array(title).max(12)]),
    columns: z.number().int().min(1).max(4), multiSelect: z.boolean().optional(), ...accent,
  }, { value: formBinding }),
  ColorPicker: declareComponent("ColorPicker", {
    value: hexColor, swatches: z.array(hexColor).max(16).optional(), allowCustom: z.boolean().optional(),
  }, { value: formBinding }),
  Modal: declareComponent("Modal", overlay, {}),
  Accordion: declareComponent("Accordion", {
    items: z.array(tab).min(1).max(20), allowMultiple: z.boolean().optional(),
    defaultOpen: z.array(z.number().int().min(0).max(19)).max(20).optional(), ...accent,
  }, {}),
  Carousel: declareComponent("Carousel", {
    children: childList, itemsPerView: z.number().int().min(1).max(4), showDots: z.boolean().optional(), ...accent,
  }, {}),
  Tooltip: declareComponent("Tooltip", { child: componentId, text: detail, ...accent }, {}),
  Popover: declareComponent("Popover", overlay, {}),
  Avatar: declareComponent("Avatar", { ...avatarFields, ...mediaSource }, mediaSourceBindings),
  AvatarGroup: declareComponent("AvatarGroup", { items: z.array(avatar).min(1).max(20), max: z.number().int().min(1).max(20), ...accent }, {}),
  Timeline: declareComponent("Timeline", {
    items: z.array(z.object({ title, time: title.optional(), text: detail.optional(), icon: iconName.optional(), ...accent }).strict()).min(1).max(50),
    orientation: z.enum(["vertical", "horizontal"]), ...accent,
  }, {}),
  ProgressRing: declareComponent("ProgressRing", {
    label: title.or(blankDisplay), value: progressValue, size: z.union([smallSize, z.number().int().min(32).max(320)]),
    thickness: z.number().min(1).max(16).optional(), ...accent,
  }, { label: computed(title), value: computed(progressValue) }),
  Countdown: declareComponent("Countdown", {
    target: z.string().max(48).datetime({ offset: true }), label: title.optional(), format: z.enum(["dhms", "hms", "compact"]),
    finishedText: detail.optional(), ...accent,
  }, {}),
  Quote: declareComponent("Quote", { text: nodeText, author: title.optional(), source: link.optional(), ...accent }, {}),
  Callout: declareComponent("Callout", { title: title.optional(), text: nodeText, icon: iconName.optional(), ...accent }, {}),
  TagGroup: declareComponent("TagGroup", { tags: z.array(z.object({ label: title, ...accent }).strict()).min(1).max(30), ...accent }, {}),
  Breadcrumb: declareComponent("Breadcrumb", { items: navigationItems(navItem, resolvedEvent, 8), ...accent },
    { items: navigationItems(navItem, eventAction, 8) }),
  Menu: declareComponent("Menu", { items: navigationItems(menuItem, resolvedEvent, 20), ...accent },
    { items: navigationItems(menuItem, eventAction, 20) }),
} as const;

const [firstComponent, ...otherComponents] = Object.values(a2uiCompositionCatalog).map(({ wire }) => wire);
const componentSchema = z.discriminatedUnion("component", [firstComponent!, ...otherComponents]);
type WireComponent = z.infer<typeof componentSchema>;
export type A2uiRenderComponent = z.infer<(typeof a2uiCompositionCatalog)[keyof typeof a2uiCompositionCatalog]["resolved"]>;
export type A2uiRenderNode = { component: A2uiRenderComponent; children: A2uiRenderNode[]; valuePath?: string; placement?: z.infer<typeof gridPlacement> };
const previewFormComponents = ["Toggle", "SegmentedControl", "Rating", "RadioCards", "ColorPicker"] as const;
const formComponents = ["TextField", "ChoicePicker", "CheckBox", "Slider", "DateTimeInput", "Custom", ...previewFormComponents] as const;
type FormInput = Extract<A2uiRenderComponent, { component: typeof formComponents[number] }>;
export type A2uiActionValue = z.infer<typeof actionValue>;

function isFormInput<Component extends A2uiRenderComponent | WireComponent>(component: Component): component is Extract<Component, { component: FormInput["component"] }> {
  return (formComponents as readonly string[]).includes(component.component) &&
    (component.component !== "Custom" || component.value !== undefined);
}

function isPreviewForm<Component extends A2uiRenderComponent | WireComponent>(
  component: Component,
): component is Extract<Component, { component: typeof previewFormComponents[number] }> {
  return (previewFormComponents as readonly string[]).includes(component.component);
}

const sensitivePurpose = (value: string) => /\b(?:passwords?|passcodes?|passphrases?|credentials?|secrets?|(?:access|auth|refresh|bearer|session|security|enter) token|api key|private key|(?:credit |debit |payment )?card number|credit card|debit card|cvv|cvc|otp|one time (?:code|password)|(?:sign|log) ?in)\b/i
  .test(value.normalize("NFKC").replace(/([a-z0-9])([A-Z])/g, "$1 $2").replace(/[^a-z0-9]+/gi, " "));

export function a2uiDateInputType({ enableDate, enableTime }: Pick<Extract<FormInput, { component: "DateTimeInput" }>, "enableDate" | "enableTime">) {
  if (enableDate && !enableTime) return "date";
  if (enableTime && !enableDate) return "time";
  return "datetime-local";
}

const minuteTime = z.string().regex(/^(?:[01]\d|2[0-3]):[0-5]\d$/);
const dateValue = z.string().date();

function validDateInput(component: Extract<FormInput, { component: "DateTimeInput" }>, value: string) {
  const type = a2uiDateInputType(component);
  const valid = (entry: string) => {
    if (type === "date") return dateValue.safeParse(entry).success;
    if (type === "time") return minuteTime.safeParse(entry).success;
    return entry.length === 16 && entry[10] === "T" && dateValue.safeParse(entry.slice(0, 10)).success && minuteTime.safeParse(entry.slice(11)).success;
  };
  const { min, max } = component;
  return (min === undefined || valid(min)) && (max === undefined || valid(max)) && (min === undefined || max === undefined || min <= max) &&
    (value === "" || (valid(value) && (min === undefined || min <= value) && (max === undefined || value <= max)));
}

function validFormValue(component: FormInput, value: unknown): value is A2uiActionValue {
  switch (component.component) {
    case "TextField":
      return typeof value === "string" && formText.safeParse(value).success &&
        (component.variant !== "number" || value === "" || (/^[+-]?(?:\d+(?:\.\d+)?|\.\d+)(?:e[+-]?\d+)?$/i.test(value) && Number.isFinite(Number(value))));
    case "ChoicePicker": {
      const allowed = new Set(component.options.map((option) => option.value));
      return Array.isArray(value) && allowed.size === component.options.length && new Set(value).size === value.length &&
        (component.variant === "multipleSelection" || value.length <= 1) && value.every((entry: unknown) => typeof entry === "string" && allowed.has(entry));
    }
    case "CheckBox": case "Toggle": return typeof value === "boolean";
    case "SegmentedControl":
      return component.options.some((option) => option.value === value) && new Set(component.options.map((option) => option.value)).size === component.options.length;
    case "Rating":
      return typeof value === "number" && value >= 0 && value <= (component.max ?? 5) && Number.isInteger(value * (component.allowHalf ? 2 : 1));
    case "RadioCards": {
      const allowed = new Set(component.options.map((option) => option.value));
      if (allowed.size !== component.options.length) return false;
      return component.multiSelect
        ? Array.isArray(value) && new Set(value).size === value.length && value.every((entry) => typeof entry === "string" && allowed.has(entry))
        : typeof value === "string" && (value === "" || allowed.has(value));
    }
    case "ColorPicker":
      return typeof value === "string" && hexColor.safeParse(value).success;
    case "Slider": return typeof value === "number" && Number.isFinite(value) && value >= (component.min ?? 0) && value <= component.max;
    case "DateTimeInput": return typeof value === "string" && validDateInput(component, value);
    case "Custom": return CustomValueSchema.safeParse(value).success;
  }
}

function editableFormValue(component: FormInput, value: unknown): value is A2uiActionValue {
  if (!validFormValue(component, value)) return false;
  if (component.component === "Rating") return !component.readOnly;
  if (component.component === "ColorPicker" && !component.allowCustom) {
    return component.swatches?.some((color) => color.toLowerCase() === String(value).toLowerCase()) ?? false;
  }
  return true;
}

function hasSensitiveJson(value: JsonValue): boolean {
  if (typeof value === "string") return redactCliOutput(value) !== value;
  if (Array.isArray(value)) return value.some(hasSensitiveJson);
  return value !== null && typeof value === "object" && Object.entries(value).some(([key, entry]) =>
    sensitivePurpose(key) || redactCliOutput(key) !== key || hasSensitiveJson(entry));
}

const dataModel = z.record(z.string().refine((key) => !unsafeKey(key) && !invalidText.test(key)), z.unknown())
  .refine(safeModelValue, "Use JSON data with safe keys and at most 12 nested containers.");
const composition = z.object({ components: z.array(componentSchema).min(1).max(MAX_COMPONENTS), data: dataModel, summary, width, theme }).strict();
export type A2uiComposition = z.infer<typeof composition>;

function childIds(component: WireComponent | A2uiRenderComponent) {
  if ("child" in component) return [component.child];
  if ("tabs" in component) return component.tabs.map(({ child }) => child);
  if (component.component === "Accordion") return component.items.map(({ child }) => child);
  if ("trigger" in component) return [component.trigger, component.content];
  if ("children" in component) return Array.isArray(component.children)
    ? component.children.map((child) => typeof child === "string" ? child : child.componentId)
    : [component.children.componentId];
  return [];
}

function mediaSourceIssue(component: WireComponent | A2uiRenderComponent) {
  if (component.component === "Avatar") return component.url !== undefined && component.artifactId !== undefined
    ? "Provide at most one avatar image source." : undefined;
  if (component.component !== "Image" && component.component !== "Video" && component.component !== "AudioPlayer" && component.component !== "Model3D") return;
  if ((component.url === undefined) === (component.artifactId === undefined)) {
    return `Provide exactly one ${component.component === "Image" ? "image" : "media"} source, url or artifactId.`;
  }
}

function checkGraph(components: WireComponent[], context: z.RefinementCtx) {
  const ids = new Map<string, { component: WireComponent; index: number }>();
  const heights = new Map<string, number>();
  const active = new Set<string>();
  const fail = (path: (string | number)[], message: string) =>
    context.addIssue({ code: "custom", path: ["components", ...path], message });
  if (components.filter((component) => component.component === "Custom").length > CUSTOM_MAX_INSTANCES) fail([], "Use at most eight Custom blocks per surface.");
  for (const [index, component] of components.entries()) {
    if (ids.has(component.id)) fail([index, "id"], "Use a unique component ID.");
    const issue = mediaSourceIssue(component);
    if (issue) fail([index], issue);
    if (component.component === "Accordion" && component.defaultOpen?.some((item) => item >= component.items.length)) {
      fail([index, "defaultOpen"], "Use indices of existing accordion items.");
    }
    if (component.component === "Grid" && component.columns !== "auto") {
      const columns = component.columns;
      if (component.minItemWidth !== undefined) fail([index, "minItemWidth"], "Use minItemWidth with automatic columns.");
      if (Array.isArray(component.children) && component.children.some((child) =>
        typeof child !== "string" && (child.colSpan ?? 1) > columns)) {
        fail([index, "children"], "Column spans must fit within the grid.");
      }
    }
    ids.set(component.id, { component, index });
  }
  if (!ids.has("root")) fail([], "Provide a component with ID root.");
  function height(id: string): number {
    const cached = heights.get(id);
    if (cached !== undefined) return cached;
    const entry = ids.get(id)!;
    if (active.has(id)) {
      fail([entry.index], "Remove the child reference cycle.");
      return 0;
    }
    active.add(id);
    let maxChild = 0;
    for (const child of childIds(entry.component)) {
      if (!ids.has(child)) fail([entry.index], "Every child ID must match a component.");
      else maxChild = Math.max(maxChild, height(child));
    }
    active.delete(id);
    heights.set(id, maxChild + 1);
    return maxChild + 1;
  }
  if (ids.has("root")) height("root");
  for (const [id, { index }] of ids) {
    if (!heights.has(id)) fail([index], "Connect every component to root.");
    height(id);
  }
  if ([...heights.values()].some((depth) => depth > MAX_DEPTH)) fail([], "Use at most 12 component levels.");
}

// These bindings can read device-local data. Sources that can fetch media, open links,
// or provide data to Custom blocks resolve against the committed model.
const displayProps: Partial<Record<WireComponent["component"], Record<string, z.ZodTypeAny>>> = {
  Text: { text: nodeText }, Image: { alt: title }, AudioPlayer: { description: detail.optional() },
  Link: { label: title }, Progress: { label: title, value: progressValue }, Badge: { label: title },
  ProgressRing: { label: title, value: progressValue },
  Alert: { text: nodeText, title: title.optional() }, Collapsible: { title },
  Code: { text: codeText, language: title.optional() },
};
const collectionEffects = new Set(["Image", "Video", "AudioPlayer", "Model3D", "Link", "Table", "Chart", "Stats", "Itinerary", "ImageGallery", "FollowUpChips", "Custom",
  "Avatar", "AvatarGroup", "RadioCards", "Quote", "Breadcrumb", "Menu"]);

type LocalView = { data: A2uiComposition["data"]; locale: string | undefined };

function materialize(input: A2uiComposition, partial: boolean, context?: z.RefinementCtx, local?: LocalView): A2uiRenderNode | null {
  const entries = new Map(input.components.map((component, index) => [component.id, { component, index }]));
  const customPaths = new Set(input.components.flatMap((component) =>
    component.component === "Custom" && component.value ? [component.value.path] : []));
  const formPaths = new Map<string, string>();
  const safeCollections = new Map<string, boolean>();
  function canRepeatLocally(id: string): boolean {
    const known = safeCollections.get(id);
    if (known !== undefined) return known;
    const component = entries.get(id)?.component;
    safeCollections.set(id, false);
    const allowed = !!component && !collectionEffects.has(component.component) && childIds(component).every(canRepeatLocally);
    safeCollections.set(id, allowed);
    return allowed;
  }
  const viewData = local?.data ?? input.data;
  let remaining = MAX_COMPONENTS;
  let customRemaining = CUSTOM_MAX_INSTANCES;
  let bytes = 0;
  function visit(id: string, scope: unknown, nested: boolean, depth: number): A2uiRenderNode | null {
    const entry = entries.get(id);
    if (!entry) return null;
    const { component, index } = entry;
    const path = ["components", index];
    if (component.component === "Custom" && --customRemaining < 0) {
      context?.addIssue({ code: "custom", path, message: "Use at most eight Custom block instances per surface." });
      return null;
    }
    const interactive = (isFormInput(component) && !(component.component === "Rating" && typeof component.value === "number" && component.readOnly)) ||
      component.component === "Button";
    if (interactive && ((partial && !isPreviewForm(component)) || nested)) {
      if (nested) context?.addIssue({ code: "custom", path, message: "Place form controls outside repeated collections." });
      return null;
    }
    if (--remaining < 0 || depth > MAX_DEPTH || bytes > A2UI_MAX_BYTES) {
      context?.addIssue({ code: "custom", path, message: "Reduce the size or depth of the expanded surface." });
      return null;
    }
    const resolve = (value: unknown, field: (string | number)[]) => {
      const bound = binding.safeParse(value);
      if (!bound.success) return value;
      const result = readPointer(bound.data.path, input.data, nested ? scope : input.data, nested);
      if (result === undefined) context?.addIssue({ code: "custom", path: [...path, ...field], message: "The binding must resolve to a value in the data model." });
      return result;
    };
    const display = displayProps[component.component];
    const values: Record<string, unknown> = {};
    for (const [key, prop] of Object.entries(component)) {
      const schema = display?.[key];
      if (schema && isA2uiCall(prop)) {
        const result = evaluateA2uiValue(prop, viewData, local?.locale, scope, nested);
        const rendered = schema.safeParse(key !== "value" && (typeof result === "number" || typeof result === "boolean") ? String(result) : result);
        if (rendered.success) values[key] = rendered.data;
        else if (!schema.isOptional()) {
          if (key === "value" || partial) return null;
          values[key] = "";
        }
        continue;
      }
      if (schema && local) {
        const bound = binding.safeParse(prop);
        if (bound.success) {
          const rendered = schema.safeParse(readPointer(bound.data.path, viewData, scope, nested));
          if (rendered.success) {
            values[key] = rendered.data;
            continue;
          }
        }
      }
      const resolved = resolve(prop, [key]);
      // The resolved schemas allow an empty computed result; existing bindings still
      // have to satisfy the declared display prop.
      if (schema && resolved === "" && !schema.safeParse(resolved).success) {
        context?.addIssue({ code: "custom", path: [...path, key], message: "Use a nonempty display value." });
        return null;
      }
      values[key] = resolved;
    }
    if (component.component === "Tabs") values.tabs = component.tabs.map((entry, index) => ({
      ...entry, title: resolve(entry.title, ["tabs", index, "title"]),
    })).filter((entry) => !partial || title.safeParse(entry.title).success);
    if (component.component === "ChoicePicker") values.options = component.options.map((option, optionIndex) => ({
      ...option, label: resolve(option.label, ["options", optionIndex, "label"]),
    }));
    const resolveEvent = (action: z.infer<typeof eventAction>, label?: string) => {
      const { name, context: eventContext = {} } = action.event;
      if (component.id.length > 160 || sensitivePurpose(name) || Object.keys(eventContext).some(sensitivePurpose) ||
        (label && (sensitivePurpose(label) || redactCliOutput(label) !== label)) || Object.values(eventContext).some((value) => {
        const bound = binding.safeParse(value);
        return bound.success && pointerSegments(bound.data.path).some(sensitivePurpose);
      })) {
        context?.addIssue({ code: "custom", path, message: "Use non-sensitive action bindings." });
        return undefined;
      }
      const resolvedContext = Object.fromEntries(Object.entries(eventContext).map(([key, value]) => {
        const field = ["action", "event", "context", key];
        const resolvedValue = resolve(value, field);
        const bound = binding.safeParse(value);
        const schema = bound.success && customPaths.has(bound.data.path) ? CustomValueSchema : standardActionValue;
        if (!schema.safeParse(resolvedValue).success) context?.addIssue({ code: "custom", path: [...path, ...field], message: "Use a valid action value." });
        return [key, resolvedValue];
      }));
      if (a2uiBytes(resolvedContext) > A2UI_ACTION_MAX_BYTES) {
        context?.addIssue({ code: "custom", path, message: "Use a bounded action context." });
        return undefined;
      }
      return { event: { name, context: resolvedContext } };
    };
    if (component.component === "Button" && "event" in component.action) {
      values.action = resolveEvent(component.action);
    }
    if (component.component === "Breadcrumb" || component.component === "Menu") {
      const names = new Set<string>();
      values.items = component.items.map(({ action, ...item }) => {
        if (!action || partial) return item;
        const name = action.event.name;
        if (nested || names.has(name)) {
          context?.addIssue({ code: "custom", path, message: "Use distinct action names and keep navigation actions outside repeated collections." });
          return item;
        }
        names.add(name);
        return { ...item, action: resolveEvent(action, item.label) };
      });
    }
    if (partial && component.component === "Flow") values.data = partialA2uiFlow(values.data);
    if (partial && component.component === "ImageGallery") values.data = partialGallery(values.data);
    const parsed = a2uiCompositionCatalog[component.component].resolved.safeParse(values);
    if (!parsed.success) {
      for (const issue of parsed.error.issues.slice(0, 8)) context?.addIssue({ ...issue, path: [...path, ...issue.path] });
      return null;
    }
    const resolved = parsed.data;
    let valuePath: string | undefined;
    if (isFormInput(resolved) && (!validFormValue(resolved, resolved.value) ||
      (component.component === "Rating" && typeof component.value === "number" && !component.readOnly))) {
      context?.addIssue({ code: "custom", path, message: "Use a valid initial value and bounds." });
      return null;
    }
    const boundValue = isFormInput(component) ? formBinding.safeParse(component.value).data : undefined;
    if (boundValue && isFormInput(resolved)) {
      const fieldPath = boundValue.path;
      const overlaps = [...formPaths].some(([other, id]) => id !== component.id &&
        (other === fieldPath || other.startsWith(`${fieldPath}/`) || fieldPath.startsWith(`${other}/`)));
      const label = resolved.component === "Custom" ? resolved.title : "label" in resolved ? resolved.label : undefined;
      if (overlaps || sensitivePurpose(label ?? "") || pointerSegments(fieldPath).some(sensitivePurpose)) {
        context?.addIssue({ code: "custom", path, message: "Use a distinct, non-sensitive field with a valid initial value and bounds." });
        return null;
      }
      formPaths.set(fieldPath, component.id);
      valuePath = fieldPath;
      if (local && resolved.component !== "Custom") {
        const value = readPointer(fieldPath, viewData, viewData, false);
        if (validFormValue(resolved, value)) Object.assign(resolved, { value });
      }
    }
    const issue = mediaSourceIssue(resolved);
    if (issue) {
      context?.addIssue({ code: "custom", path, message: issue });
      return null;
    }
    if (partial && "artifactId" in resolved && resolved.artifactId) {
      if (resolved.component === "Avatar") delete resolved.artifactId;
      else return null;
    }
    if (partial && resolved.component === "AvatarGroup") {
      resolved.items = resolved.items.map(({ artifactId: _artifact, ...avatar }) => avatar);
    }
    if (partial && resolved.component === "RadioCards") {
      resolved.options = resolved.options.map(({ artifactId: _artifact, ...option }) => option);
    }
    if (partial && resolved.component === "ImageGallery") {
      const { id, weight, data } = resolved;
      const remoteItems = data.items.filter((item) => "url" in item);
      if (!remoteItems.length) return { component: { id, component: "Text", weight, text: galleryPreviewText(data) }, children: [] };
      resolved.data = { ...data, items: remoteItems };
    }
    if (partial && resolved.component === "FollowUpChips") return null;
    bytes += a2uiBytes(resolved);
    if (bytes > A2UI_MAX_BYTES) {
      context?.addIssue({ code: "custom", path, message: "The expanded surface exceeds 256 KiB." });
      return null;
    }
    const descend = (child: string) => visit(child, scope, nested, depth + 1);
    const children: A2uiRenderNode[] = [];
    if (resolved.component === "Tabs") {
      resolved.tabs = resolved.tabs.filter((tab) => {
        const child = descend(tab.child);
        if (child) children.push(child);
        return child !== null;
      });
      if (!children.length) return null;
    } else if ("children" in resolved && !Array.isArray(resolved.children)) {
      const template = resolved.children;
      const collection = readPointer(template.path, local && canRepeatLocally(template.componentId) ? viewData : input.data,
        nested ? scope : input.data, nested);
      if (!Array.isArray(collection)) {
        context?.addIssue({ code: "custom", path: [...path, "children", "path"], message: "The collection path must resolve to an array." });
        return null;
      }
      for (const item of collection) {
        const child = visit(template.componentId, item, true, depth + 1);
        if (child) children.push(child);
        if (remaining < 0 || bytes > A2UI_MAX_BYTES) break;
      }
    } else if (resolved.component === "Grid" && Array.isArray(resolved.children)) {
      for (const placement of resolved.children) {
        const child = descend(typeof placement === "string" ? placement : placement.componentId);
        if (child) children.push(typeof placement === "string" ? child : { ...child, placement });
      }
    } else {
      for (const childId of childIds(resolved)) {
        const child = descend(childId);
        if (child) children.push(child);
      }
      if ((resolved.component === "Card" || resolved.component === "Collapsible") && !children.length) return null;
      if ((resolved.component === "Tooltip" || resolved.component === "Accordion" || "trigger" in resolved) &&
        children.length !== childIds(resolved).length) return null;
    }
    if (resolved.component === "Button") {
      const label = children[0]?.component;
      if (label?.component !== "Text" || (!local && (!label.text || sensitivePurpose(label.text) || redactCliOutput(label.text) !== label.text))) {
        context?.addIssue({ code: "custom", path, message: "Use a Text child with a non-sensitive action label." });
        return null;
      }
    }
    if (component.component === "Text" && !nested && typeof component.text !== "string" && "path" in component.text && component.text.path.startsWith("/")) {
      valuePath = component.text.path;
    }
    return { component: resolved, children, ...(valuePath !== undefined ? { valuePath } : {}) };
  }
  return visit("root", viewData, false, 1);
}

function componentFunctionCount(component: WireComponent) {
  let count = 0;
  for (const [key, value] of Object.entries(component)) {
    if (displayProps[component.component]?.[key] && isA2uiCall(value)) count += countA2uiCalls(value);
  }
  if (component.component === "Button" && "functionCall" in component.action) count += countA2uiCalls(component.action.functionCall);
  return count;
}

function withinFunctionLimit(components: WireComponent[]) {
  let total = 0;
  for (const component of components) {
    total += componentFunctionCount(component);
    if (total > A2UI_MAX_FUNCTIONS) return false;
  }
  return true;
}

export const UiShowCompositionInputSchema = composition.superRefine((input, context) => {
  if (a2uiBytes(input) > A2UI_MAX_BYTES) {
    context.addIssue({ code: "custom", message: "The surface exceeds 256 KiB." });
    return;
  }
  if (!withinFunctionLimit(input.components)) {
    context.addIssue({ code: "custom", path: ["components"], message: "Use at most 200 function calls per surface." });
    return;
  }
  let valid = true;
  let issues = 0;
  const bounded = { path: context.path, addIssue: (issue: z.IssueData) => {
    valid = false;
    if (issues++ < 8) context.addIssue(issue);
  } };
  checkGraph(input.components, bounded);
  if (valid) materialize(input, false, bounded);
});

export const UiShowInputSchema = z.union([UiShowTemplateInputSchema, UiShowCompositionInputSchema]);
export type UiShowInput = z.infer<typeof UiShowInputSchema>;

export function resolveA2uiComposition(input: A2uiComposition): A2uiRenderNode | null {
  return materialize(input, false);
}

export function a2uiDisplayTitle(input: UiShowInput, resolved?: A2uiRenderNode | null): string | undefined {
  if ("template" in input) return input.data.title;
  const root = resolved === undefined ? resolveA2uiComposition(input) : resolved;
  if (!root) return;
  const nodes = [root];
  for (const { component, children } of nodes) {
    if ("data" in component && component.data && typeof component.data === "object" && "title" in component.data) {
      const parsed = title.safeParse(component.data.title);
      if (parsed.success) return parsed.data;
    }
    if (component.component === "Text" && component.variant?.startsWith("h")) {
      const parsed = title.safeParse(component.text);
      if (parsed.success) return parsed.data;
    }
    nodes.push(...children);
  }
}

export function hasA2uiLocalFunctions(input: A2uiComposition) {
  return input.components.some((component) => componentFunctionCount(component) > 0);
}

export function resolveA2uiLocalComposition(input: A2uiComposition, data: A2uiComposition["data"], locale?: string) {
  return materialize(input, false, undefined, { data, locale });
}

export function a2uiModelWithEdits(model: A2uiComposition["data"], edits: ReadonlyMap<string, A2uiActionValue>) {
  let data = model;
  for (const [path, value] of edits) data = setA2uiModelValue(data, path, value) ?? data;
  return data;
}

function formFields(root: A2uiRenderNode) {
  const fields = new Map<string, FormInput>();
  const nodes = [root];
  for (const node of nodes) {
    nodes.push(...node.children);
    if (node.valuePath && isFormInput(node.component) && !(node.component.component === "Rating" && node.component.readOnly)) {
      fields.set(node.valuePath, node.component);
    }
  }
  return fields;
}

function sameFormValue(left: A2uiActionValue | undefined, right: A2uiActionValue | undefined): boolean {
  if (left === right) return true;
  if (!left || !right || typeof left !== "object" || typeof right !== "object") return false;
  if (Array.isArray(left) || Array.isArray(right)) return Array.isArray(left) && Array.isArray(right) &&
    left.length === right.length && left.every((value, index) => sameFormValue(value, right[index]));
  const keys = Object.keys(left);
  return keys.length === Object.keys(right).length && keys.every((key) => Object.hasOwn(right, key) && sameFormValue(left[key], right[key]));
}

export function readA2uiLocalFormEdits(committed: A2uiRenderNode, local: A2uiRenderNode, edits: Map<string, A2uiActionValue>) {
  const fields = formFields(committed);
  const values = new Map<string, A2uiActionValue>();
  for (const [path, field] of formFields(local)) {
    if (!fields.has(path) || field.value === undefined) continue;
    if (field.component === "Custom") {
      if (edits.has(path)) values.set(path, edits.get(path)!);
    } else if (edits.has(path) || !sameFormValue(field.value, fields.get(path)?.value)) values.set(path, field.value);
  }
  return values;
}

export function retainA2uiFormEdits(previous: A2uiRenderNode, next: A2uiRenderNode, edits: Map<string, A2uiActionValue>) {
  if (!edits.size) return edits;
  const before = formFields(previous);
  const after = formFields(next);
  return new Map([...edits].filter(([path, value]) => {
    const oldField = before.get(path);
    const newField = after.get(path);
    return oldField && newField && oldField.id === newField.id && oldField.component === newField.component && editableFormValue(newField, value);
  }));
}

export type A2uiLocalEdits = ReadonlyMap<string, { componentId: string; value: unknown }>;

export function a2uiModelWithLocalEdits(data: A2uiComposition["data"], edits: ReadonlyMap<string, A2uiActionValue>, local: A2uiLocalEdits) {
  let next = a2uiModelWithEdits(data, edits);
  for (const [path, { value }] of local) next = setA2uiModelValue(next, path, value) ?? next;
  return next;
}

export function editA2uiLocalModel(model: A2uiComposition["data"], edits: A2uiLocalEdits, componentId: string, action: A2uiLocalAction) {
  const next = applyA2uiLocalAction(action, model);
  if (next === model || typeof action.args.path !== "string") return edits;
  const path = action.args.path;
  return new Map(edits).set(path, { componentId, value: readPointer(path, next, next, false) });
}

export function retainA2uiLocalEdits(input: A2uiComposition, edits: A2uiLocalEdits, sent: ReadonlySet<string>,
  previous: A2uiRenderNode, next: A2uiRenderNode): A2uiLocalEdits {
  if (!edits.size) return edits;
  const before = formFields(previous);
  const after = formFields(next);
  return new Map([...edits].filter(([path, { componentId, value }]) => {
    const component = input.components.find(({ id }) => id === componentId);
    const field = after.get(path);
    return !sent.has(path) && before.get(path)?.id === field?.id && (!field || validFormValue(field, value)) &&
      component?.component === "Button" && "functionCall" in component.action && component.action.functionCall.args.path === path;
  }));
}

function wireEvents(component: WireComponent) {
  if (component.component === "Button" && "event" in component.action) return [component.action.event];
  if (component.component === "Menu" || component.component === "Breadcrumb") return component.items.flatMap(({ action }) => action ? [action.event] : []);
  return [];
}

export function isLocalA2uiField(input: A2uiComposition, path: string) {
  return !input.components.some((component) => wireEvents(component).some((event) =>
    Object.values(event.context ?? {}).some((value) => value && typeof value === "object" && "path" in value && value.path === path)));
}

export function readA2uiChecklist(input: A2uiComposition, root: A2uiRenderNode, read: (id: string, path: string) => boolean | undefined) {
  const checks = new Map<string, A2uiActionValue>();
  for (const [path, field] of formFields(root)) {
    if (field.component !== "CheckBox" || !isLocalA2uiField(input, path)) continue;
    const value = read(field.id, path);
    if (value !== undefined) checks.set(path, value);
  }
  return checks;
}

export function a2uiActionBindings(input: A2uiComposition, componentId: string, actionId?: string) {
  const component = input.components.find((entry) => entry.id === componentId);
  const event = component && wireEvents(component).find(({ name }) => actionId === undefined || name === actionId);
  return Object.entries(event?.context ?? {}).flatMap(([key, value]) =>
    value && typeof value === "object" && "path" in value ? [{ key, path: value.path }] : []);
}

/** Resolve the event against the committed model, accepting edits only for selected input bindings. */
export function resolveA2uiAction(input: A2uiComposition, request: Pick<A2uiActionRequest, "componentId" | "actionId" | "values">) {
  const root = resolveA2uiComposition(input);
  const nodes = root ? [root] : [];
  const fields = new Map<string, FormInput>();
  let source: A2uiRenderNode | undefined;
  for (const node of nodes) {
    nodes.push(...node.children);
    if (node.valuePath && isFormInput(node.component)) fields.set(node.valuePath, node.component);
    if (node.component.id === request.componentId) source = node;
  }
  let action: z.infer<typeof resolvedEvent> | undefined;
  let label: string | undefined;
  if (source?.component.component === "Button" && "event" in source.component.action) {
    const text = source.children[0]?.component;
    if (text?.component === "Text") {
      action = source.component.action;
      label = text.text;
    }
  } else if (source?.component.component === "Menu" || source?.component.component === "Breadcrumb") {
    const item = source.component.items.find(({ action }) => action?.event.name === request.actionId);
    action = item?.action;
    label = item?.label;
  }
  if (!action || action.event.name !== request.actionId || !label) return { error: "unknown_action" } as const;
  const { name, context: defaults } = action.event;
  const context = { ...defaults };
  const editable = new Map(a2uiActionBindings(input, request.componentId, request.actionId).map(({ key, path }) => [key, fields.get(path)]));
  const byPath = new Map<FormInput, A2uiActionValue>();
  for (const [key, value] of Object.entries(request.values)) {
    const field = editable.get(key);
    if (!field || !editableFormValue(field, value)) return { error: "invalid_action_values" } as const;
    const previous = byPath.get(field);
    if (previous !== undefined && JSON.stringify(previous) !== JSON.stringify(value)) return { error: "invalid_action_values" } as const;
    byPath.set(field, value);
  }
  for (const [key, field] of editable) {
    if (field && byPath.has(field)) context[key] = byPath.get(field)!;
  }
  const json = JSON.stringify(context);
  if (a2uiBytes(context) > A2UI_ACTION_MAX_BYTES || redactCliOutput(json) !== json || Object.values(context).flat().some(
    (value) => typeof value === "string" && redactCliOutput(value) !== value,
  )) return { error: "invalid_action_values" } as const;
  return { name, label, context };
}

export function buildA2uiCompositionPreview(
  rawComponents: unknown[], rawData: unknown, rawSummary: unknown, rawWidth?: unknown, rawTheme?: unknown,
): A2uiComposition | null {
  if (rawComponents.length > MAX_COMPONENTS) return null;
  const data = dataModel.safeParse(rawData ?? {});
  const description = summary.safeParse(rawSummary ?? "Building visual");
  const surfaceWidth = width.safeParse(rawWidth);
  const surfaceTheme = theme.safeParse(rawTheme);
  if (!data.success || !description.success || !surfaceWidth.success || !surfaceTheme.success) return null;
  const components = rawComponents.flatMap((node) => {
    if (node && typeof node === "object" && "component" in node && node.component === "Custom" && "id" in node) {
      const label = "title" in node ? title.safeParse(node.title) : undefined;
      const placeholder = componentSchema.safeParse({ id: node.id, component: "Text", variant: "caption", weight: "weight" in node ? node.weight : undefined,
        text: label?.success ? `Building ${label.data}…` : "Building custom block…" });
      return placeholder.success ? [placeholder.data] : [];
    }
    if (node && typeof node === "object" && "component" in node && "data" in node) {
      if (node.component === "Flow") {
        const flow = partialA2uiFlow(node.data);
        if (flow) node = { ...node, data: flow };
      } else if (node.component === "ImageGallery" && "id" in node) {
        const gallery = partialGallery(node.data);
        if (gallery) node = gallery.items.some((item) => "url" in item)
          ? { ...node, data: gallery } : { id: node.id, component: "Text", text: galleryPreviewText(gallery) };
      }
    }
    const parsed = componentSchema.safeParse(node);
    return parsed.success ? [parsed.data] : [];
  });
  if (!withinFunctionLimit(components)) return null;
  const tree = materialize({ components, data: data.data, summary: description.data }, true);
  if (!tree) return null;

  // Close the preview over the parts we can render. Raw model values and unavailable
  // artifact references stay on the tool side until final validation and authorization.
  const flattened: WireComponent[] = [];
  const previewData: A2uiComposition["data"] = {};
  const emitted = new Set<string>(["root"]);
  function emit(node: A2uiRenderNode, id: string) {
    const component = { ...node.component, id };
    if (component.component === "Button") return;
    if (isPreviewForm(component)) {
      const key = `field${flattened.length}`;
      const parsed = componentSchema.safeParse({ ...component, value: { path: `/${key}` } });
      if (parsed.success) {
        previewData[key] = component.value;
        flattened.push(parsed.data);
      }
      return;
    }
    if (isFormInput(component)) return;
    if (component.component === "Breadcrumb" || component.component === "Menu") {
      const items = component.items.map(({ action: _action, ...item }) => item);
      if (component.component === "Breadcrumb") flattened.push({ ...component, items });
      else flattened.push({ ...component, items });
      return;
    }
    flattened.push(component);
    const children = node.children.map((child) => {
      const original = child.component.id;
      let childId = original;
      if (emitted.has(childId)) {
        let occurrence = 1;
        do {
          childId = `${original}:preview-${occurrence++}`;
        } while (emitted.has(childId) || components.some(({ id }) => id === childId));
      }
      emitted.add(childId);
      emit(child, childId);
      return childId;
    });
    if (component.component === "Grid") component.children = node.children.map((child, index) =>
      child.placement ? { ...child.placement, componentId: children[index]! } : children[index]!);
    else if ("children" in component) component.children = children;
    if ("child" in component) component.child = children[0]!;
    if (component.component === "Tabs") component.tabs = component.tabs.map((tab, index) => ({ ...tab, child: children[index]! }));
    if (component.component === "Accordion") component.items = component.items.map((item, index) => ({ ...item, child: children[index]! }));
    if ("trigger" in component) [component.trigger, component.content] = [children[0]!, children[1]!];
    if (component.component === "Stats" && component.data.image && "artifactId" in component.data.image) delete component.data.image;
    if (component.component === "Table" || component.component === "Itinerary") {
      const items = component.component === "Table" ? component.data.items : component.data.stops;
      for (const item of items) if (item.image && "artifactId" in item.image) delete item.image;
    }
  }
  emit(tree, "root");
  return { components: flattened, data: previewData, summary: description.data, ...(surfaceWidth.data ? { width: surfaceWidth.data } : {}),
    ...(surfaceTheme.data ? { theme: surfaceTheme.data } : {}) };
}
export const UiShowHelpSchema = z.object({ help: z.literal(true) }).strict();
const surfaceTarget = { surfaceId: uuid, expectedRevision: z.number().int().positive().safe() };
const updatePath = formPath.refine((path) => path !== "/", "Use data to replace the root model.");
const dataUpdate = z.object({
  path: updatePath,
  value: jsonValue,
}).strict();
const dataUpdates = z.array(z.union([
  dataUpdate.extend({ op: z.literal("set").optional() }),
  z.object({ op: z.literal("append"), path: updatePath, value: z.array(jsonValue) }).strict(),
  z.object({ op: z.literal("remove"), path: updatePath }).strict(),
])).min(1).max(MAX_COMPONENTS);
const componentUpdates = z.array(z.discriminatedUnion("op", [
  z.object({ op: z.literal("set"), component: componentSchema }).strict(),
  z.object({ op: z.literal("remove"), id: componentId }).strict(),
])).min(1).max(MAX_COMPONENTS);
export const UiUpdateInputSchema = z.object({
  ...surfaceTarget,
  components: composition.shape.components.optional(),
  componentUpdates: componentUpdates.optional(),
  data: dataModel.optional(),
  dataUpdates: dataUpdates.optional(),
  summary: summary.optional(),
}).strict().refine((input) => input.components !== undefined || input.componentUpdates !== undefined ||
  input.data !== undefined || input.dataUpdates !== undefined, "Provide components, componentUpdates, data, or dataUpdates.");
export const UiCloseInputSchema = z.object(surfaceTarget).strict();

/** Apply ordered edits to a copy. Array paths address existing indices. */
export function applyA2uiDataUpdates(model: unknown, updates: z.infer<typeof dataUpdates>): Record<string, unknown> | null {
  const parsed = dataModel.safeParse(model);
  if (!parsed.success) return null;
  const next = structuredClone(parsed.data);
  for (const update of updates) {
    const segments = pointerSegments(update.path);
    const key = segments.pop()!;
    let parent = next;
    for (const segment of segments) {
      const child = hasDataKey(parent, segment) ? parent[segment] : undefined;
      if (!child || typeof child !== "object") return null;
      parent = child as Record<string, unknown>;
    }
    const exists = hasDataKey(parent, key);
    if (Array.isArray(parent) && !exists) return null;
    if (update.op === "append") {
      const target = exists ? parent[key] : undefined;
      if (!Array.isArray(target)) return null;
      for (const item of structuredClone(update.value)) target.push(item);
    } else if (update.op === "remove") {
      if (!exists) return null;
      if (Array.isArray(parent)) parent.splice(Number(key), 1);
      else delete parent[key];
    } else {
      parent[key] = structuredClone(update.value);
    }
  }
  return next;
}
export const HtmlRenderInputSchema = z.object({
  ...htmlPageFields, summary,
  html: pageSource,
  replace: UiCloseInputSchema.optional(),
}).strict();
export type A2uiImage = z.infer<typeof image>;

/** Tells the model the surface is already on screen, so it answers instead of drawing it again. */
export const UI_SHOWN_NOTE = "The person sees this now. To place it at a point in your answer, write [[visual:<surfaceId>]] on its own line there; otherwise it stays above your text. Do not show this content again unless they ask for a change; a later part of the answer may get its own visual." as const;
export const UiShowResultSchema = z.object({
  surfaceId: uuid,
  revision: z.number().int().positive().safe(),
  // Optional: receipts stored before these fields carry only the id and revision.
  status: z.enum(["shown", "closed"]).optional(),
  note: z.literal(UI_SHOWN_NOTE).optional(),
}).strict();
export type UiShowResult = z.infer<typeof UiShowResultSchema>;

// A bot places a visual it showed with a line of its own in the answer. Lines in fenced code stay text.
const VISUAL_MARKER = /^[ \t]*\[\[visual:([0-9a-f]{8}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{12})\]\][ \t]*$/i;
const PARTIAL_MARKER = /^[ \t]*\[\[(?:v(?:i(?:s(?:u(?:a(?:l(?::[0-9a-f-]*\]?)?)?)?)?)?)?)?$/i;
const FENCE = /^[ \t]{0,3}(`{3,}|~{3,})/;

export type AnswerPiece = { kind: "text"; text: string } | { kind: "visual"; surfaceId: string };

/**
 * The answer as text and the visuals placed in it, in reading order. While the answer streams, a marker that
 * is still arriving is left out so it never shows as text. A visual placed twice keeps its first place.
 */
export function splitVisualMarkers(text: string, { streaming = false }: { streaming?: boolean } = {}): AnswerPiece[] {
  if (!text.includes("[[")) return [{ kind: "text", text }];
  const pieces: AnswerPiece[] = [];
  const placed = new Set<string>();
  const lines = text.split("\n");
  let buffer: string[] = [];
  let fence: string | undefined;
  const flush = () => {
    if (buffer.join("\n").trim()) pieces.push({ kind: "text", text: buffer.join("\n") });
    buffer = [];
  };
  for (const [index, line] of lines.entries()) {
    const open = FENCE.exec(line)?.[1];
    if (open && (!fence || (open[0] === fence[0] && open.length >= fence.length))) fence = fence ? undefined : open;
    const id = fence ? undefined : VISUAL_MARKER.exec(line)?.[1]?.toLowerCase();
    if (id) {
      if (!placed.has(id)) {
        placed.add(id);
        flush();
        pieces.push({ kind: "visual", surfaceId: id });
      }
      continue;
    }
    if (streaming && !fence && index === lines.length - 1 && PARTIAL_MARKER.test(line)) continue;
    buffer.push(line);
  }
  flush();
  return pieces.length ? pieces : [{ kind: "text", text: "" }];
}

/** The IDs of the visuals an answer places, in order. */
export function placedVisualIds(text: string): string[] {
  return splitVisualMarkers(text).flatMap((piece) => piece.kind === "visual" ? [piece.surfaceId] : []);
}

/** The answer without its visual markers, for places that show only text: exports, search, messaging channels. */
export function stripVisualMarkers(text: string): string {
  if (!text.includes("[[visual:")) return text;
  return splitVisualMarkers(text).flatMap((piece) => piece.kind === "text" ? [piece.text] : []).join("\n").replace(/\n{3,}/g, "\n\n");
}
export type UiShowFailure = {
  code: "invalid_arguments" | "surface_limit" | "attempt_limit" | "run_unavailable" | "storage_unavailable" | "not_found" | "revision_conflict";
  issues: Array<{ path: Array<string | number>; code: string; message: string }>;
  retriesLeft: number;
};

const surfaceHeader = z.object({
  surfaceId: uuid,
  revision: z.number().int().positive().safe(),
  // Remote AG-UI message and call IDs are opaque strings, for an A2UI surface and an HTML page alike.
  anchorMessageId: componentId,
  toolCallId: componentId,
  botName: z.string().min(1).max(160),
  summary,
});

const a2uiCatalogHeader = surfaceHeader.extend({
  catalogId: z.string().min(1).max(160),
  catalogRevision: z.number().int().positive(),
  schemaVersion: z.string().min(1).max(24),
  width,
});
const visualMediaResolution = z.object({
  kind: VisualMediaKindSchema, url: RichUiLinkUrlSchema, artifactId: uuid,
}).strict();
export type A2uiMediaResolution = z.infer<typeof visualMediaResolution>;

/** Apply the host's rewrite after resolving bindings, so later revisions can still edit the data model. */
export function a2uiMediaSource(
  resolutions: readonly A2uiMediaResolution[] | undefined, kind: A2uiMediaResolution["kind"], media: { url?: string | undefined; artifactId?: string | undefined },
) {
  const url = media.url && RichUiLinkUrlSchema.safeParse(media.url).data;
  const canonicalUrl = url && resolutions?.length ? visualMediaUrl(url)?.href : undefined;
  const artifactId = media.artifactId ?? resolutions?.find((item) => item.kind === kind && item.url === canonicalUrl)?.artifactId;
  return { artifactId: artifactId || undefined, source: url ? { label: "Source", url } : undefined };
}

// The header is readable even when a newer catalog needs a renderer this client does not have.
export const A2uiSurfaceSchema = a2uiCatalogHeader.extend({
  a2ui_operations: z.array(z.unknown()),
  resolvedMedia: z.array(visualMediaResolution).max(VISUAL_MEDIA_LIMITS.runUrls).optional(),
  closed: z.literal(true).optional(),
  mutationToolCallId: a2uiCatalogHeader.shape.toolCallId.optional(),
}).strict();
export type A2uiSurface = z.infer<typeof A2uiSurfaceSchema>;
const previewSurface = A2uiSurfaceSchema.omit({ anchorMessageId: true, toolCallId: true, closed: true, mutationToolCallId: true, resolvedMedia: true })
  .extend({ title: title.optional() });
export type A2uiPreviewSurface = z.infer<typeof previewSurface>;
const previewHeader = z.object({ surfaceId: uuid, runId: uuid });
const previewPresentation = z.object({
  title: title.optional(), summary: summary.optional(), width,
  template: z.enum(["comparison", "chart", "stats", "itinerary", "flow", "ImageGallery",
    "Toggle", "SegmentedControl", "Rating", "RadioCards", "ColorPicker", "Modal", "Accordion", "Carousel", "Tooltip", "Popover",
    "Avatar", "AvatarGroup", "Timeline", "ProgressRing", "Countdown", "Quote", "Callout", "TagGroup", "Breadcrumb", "Table", "List", "Menu"]).optional(),
});
const previewTool = z.enum([UI_SHOW_TOOL, HTML_RENDER_TOOL]);
export const HtmlPagePreviewSchema = z.object({ title: title.optional(), width, summary: summary.optional(), html: pageSource }).strict();
export type HtmlPagePreview = z.infer<typeof HtmlPagePreviewSchema>;
export const RichUiPreviewSchema = z.discriminatedUnion("status", [
  previewHeader.extend({
    ...previewPresentation.shape, status: z.literal("building"), tool: previewTool, progressTokens: z.number().int().nonnegative(),
    surface: previewSurface.optional(), page: HtmlPagePreviewSchema.optional(),
  }).strict(),
  previewHeader.extend({ status: z.literal("retrying"), tool: previewTool }).strict(),
  previewHeader.extend({ ...previewPresentation.shape, status: z.literal("failed"), tool: previewTool }).strict(),
  previewHeader.extend({ status: z.literal("removed") }).strict(),
]).refine((preview) => preview.status !== "building" || preview.page === undefined || preview.tool === HTML_RENDER_TOOL);
export type RichUiPreview = z.infer<typeof RichUiPreviewSchema>;
export const RichUiPreviewPresentationSchema = previewPresentation;
export const HtmlPageSurfaceSchema = surfaceHeader.extend({
  htmlPage: z.object({ ...htmlPageFields, artifactId: uuid.optional() }).strict(),
  mutationToolCallId: surfaceHeader.shape.toolCallId.optional(),
}).strict();
export type HtmlPageSurface = z.infer<typeof HtmlPageSurfaceSchema>;
export const RichUiSurfaceSchema = z.union([HtmlPageSurfaceSchema, A2uiSurfaceSchema]);
export type RichUiSurface = z.infer<typeof RichUiSurfaceSchema>;

const a2uiSurfaceHeader = a2uiCatalogHeader.extend({
  closed: z.literal(true).optional(),
  template: z.enum(["comparison", "chart", "stats", "itinerary", "flow"]).optional(),
  title: title.optional(),
});
export type A2uiSurfaceHeader = z.infer<typeof a2uiSurfaceHeader>;
export const RichUiSurfaceHeaderSchema = z.union([HtmlPageSurfaceSchema, a2uiSurfaceHeader]);
export const ThreadSurfaceBodySchema = z.union([
  HtmlPageSurfaceSchema.extend({ html: pageSource, mediaArtifactIds: z.array(uuid).max(ATTACHMENTS_MAX_COUNT).optional() }),
  A2uiSurfaceSchema,
]);

const a2uiHeaderFields = z.tuple([
  z.unknown(),
  z.object({ updateComponents: z.object({ components: z.tuple([z.object({ component: z.string() })]) }) }),
  z.object({ updateDataModel: z.object({ value: z.object({ data: z.object({ title }) }) }) }),
]);

export function richUiSurfaceHeader(surface: RichUiSurface): z.infer<typeof RichUiSurfaceHeaderSchema> {
  if ("htmlPage" in surface) return surface;
  const fields = a2uiHeaderFields.safeParse(surface.a2ui_operations);
  if (fields.success) {
    const [, { updateComponents }, { updateDataModel }] = fields.data;
    const template = Object.entries(a2uiCatalog).find(([, entry]) => entry.component === updateComponents.components[0].component)?.[0];
    if (template) return a2uiSurfaceHeader.parse({ ...surface, template, title: updateDataModel.value.data.title });
  }
  const input = readA2uiSurfaceInput(surface);
  const title = input && a2uiDisplayTitle(input);
  return a2uiSurfaceHeader.parse({ ...surface, ...(title ? { title } : {}),
    ...(input && "template" in input ? { template: input.template } : {}) });
}

const wireVersion = z.enum(["v0.9", "v0.9.1"]);
const rootBinding = z.object({ path: z.literal("/data") }).strict();
const wireCreate = z.object({ version: wireVersion, createSurface: z.object({ surfaceId: uuid, catalogId: z.literal(A2UI_CATALOG), theme }).strict() }).strict();
const wireDataUpdate = z.object({ version: wireVersion, updateDataModel: dataUpdate.extend({ surfaceId: uuid }) }).strict();
const wireDelete = z.tuple([z.object({ version: z.literal("v0.9"), deleteSurface: z.object({ surfaceId: uuid }).strict() }).strict()]);
const wireOperations = z.tuple([
  wireCreate,
  z.object({ version: wireVersion, updateComponents: z.object({
    surfaceId: uuid,
    components: z.tuple([z.object({ id: z.literal("root"), component: z.enum([
      a2uiCatalog.comparison.component, a2uiCatalog.chart.component, a2uiCatalog.stats.component, a2uiCatalog.itinerary.component,
      a2uiCatalog.flow.component,
    ]), data: rootBinding }).strict()]),
  }).strict() }).strict(),
  z.object({ version: wireVersion, updateDataModel: z.object({
    surfaceId: uuid, path: z.literal("/"), value: z.object({ data: z.unknown() }).strict(),
  }).strict() }).strict(),
]).rest(wireDataUpdate);
const compositionOperations = z.tuple([
  wireCreate,
  z.object({ version: wireVersion, updateComponents: z.object({
    surfaceId: uuid, components: z.array(z.unknown()).min(1).max(MAX_COMPONENTS),
  }).strict() }).strict(),
  z.object({ version: wireVersion, updateDataModel: z.object({
    surfaceId: uuid, path: z.literal("/"), value: z.unknown(),
  }).strict() }).strict(),
]).rest(wireDataUpdate);

export function a2uiBytes(value: unknown): number {
  return new TextEncoder().encode(JSON.stringify(value)).length;
}

export function readA2uiTemplate(surface: A2uiSurface): UiShowTemplateInput | null {
  return readTemplate(surface, UiShowTemplateInputSchema);
}

export function readA2uiPreviewTemplate(surface: A2uiPreviewSurface): UiShowTemplateInput | null {
  return readTemplate(surface, UiShowPreviewInputSchema);
}

function supportedSurface(surface: A2uiPreviewSurface) {
  return surface.catalogId === A2UI_CATALOG && surface.catalogRevision === 1 && surface.schemaVersion === "0.9.1" &&
    a2uiBytes(surface) <= A2UI_MAX_BYTES;
}

function readTemplate(surface: A2uiPreviewSurface, schema: typeof UiShowTemplateInputSchema | typeof UiShowPreviewInputSchema): UiShowTemplateInput | null {
  if (!supportedSurface(surface)) return null;
  // Templates emit a single root with a fixed binding.
  const ops = wireOperations.safeParse(surface.a2ui_operations);
  if (!ops.success) return null;
  const [create, components, model, ...updates] = ops.data;
  if ([create.createSurface, components.updateComponents, model.updateDataModel, ...updates.map((op) => op.updateDataModel)]
    .some(({ surfaceId }) => surfaceId !== surface.surfaceId) || updates.length > MAX_COMPONENTS) return null;
  if (updates.some(({ updateDataModel: { path } }) => path !== "/data" && !path.startsWith("/data/"))) return null;
  const data = updates.length ? applyA2uiDataUpdates(model.updateDataModel.value, updates.map((op) => op.updateDataModel)) : model.updateDataModel.value;
  const component = components.updateComponents.components[0].component;
  const name = Object.entries(a2uiCatalog).find(([, entry]) => entry.component === component)?.[0];
  const parsed = schema.safeParse({ template: name, summary: surface.summary, data: data?.data,
    ...(create.createSurface.theme ? { theme: create.createSurface.theme } : {}),
    ...(surface.width ? { width: surface.width } : {}) });
  return parsed.success ? parsed.data : null;
}

function readComposition(surface: A2uiPreviewSurface): A2uiComposition | null {
  if (!supportedSurface(surface)) return null;
  const ops = compositionOperations.safeParse(surface.a2ui_operations);
  if (!ops.success) return null;
  const [{ createSurface }, { updateComponents }, { updateDataModel }, ...updates] = ops.data;
  if ([createSurface, updateComponents, updateDataModel, ...updates.map((op) => op.updateDataModel)]
    .some(({ surfaceId }) => surfaceId !== surface.surfaceId) || updates.length > MAX_COMPONENTS) return null;
  const data = updates.length ? applyA2uiDataUpdates(updateDataModel.value, updates.map((op) => op.updateDataModel)) : updateDataModel.value;
  const parsed = UiShowCompositionInputSchema.safeParse({
    components: updateComponents.components, data, summary: surface.summary,
    ...(createSurface.theme ? { theme: createSurface.theme } : {}),
    ...(surface.width ? { width: surface.width } : {}),
  });
  return parsed.success ? parsed.data : null;
}

export function readA2uiSurfaceInput(surface: A2uiSurface): UiShowInput | null {
  if (surface.closed) return null;
  return readA2uiTemplate(surface) ?? readComposition(surface);
}

export function isA2uiTombstone(surface: A2uiSurface): boolean {
  const ops = wireDelete.safeParse(surface.a2ui_operations);
  return surface.closed === true && supportedSurface(surface) && ops.success && ops.data[0].deleteSurface.surfaceId === surface.surfaceId;
}

export function canReplaceA2uiSurface(previous: RichUiSurface, next: RichUiSurface): boolean {
  if (previous.surfaceId !== next.surfaceId || previous.anchorMessageId !== next.anchorMessageId ||
    previous.toolCallId !== next.toolCallId || previous.revision + 1 !== next.revision) return false;
  if ("htmlPage" in previous) return "htmlPage" in next && next.htmlPage.artifactId !== undefined &&
    next.htmlPage.artifactId !== (previous.htmlPage.artifactId ?? previous.surfaceId);
  return "a2ui_operations" in next && !previous.closed;
}

export function readA2uiPreviewInput(surface: A2uiPreviewSurface): UiShowInput | null {
  if (surface.revision !== 1) return null;
  const template = readA2uiPreviewTemplate(surface);
  if (template) return template;
  const composition = readComposition(surface);
  return composition?.components.some(({ component }) => component === "Custom") ? null : composition;
}

export function readRichUiPreview(frame: {
  type?: unknown; messageId?: unknown; activityType?: unknown; content?: unknown; replace?: unknown; patch?: unknown;
}): RichUiPreview | null {
  if (frame.activityType !== A2UI_PREVIEW_ACTIVITY || (frame.type !== "ACTIVITY_SNAPSHOT" && frame.type !== "ACTIVITY_DELTA")) return null;
  const delta = frame.type === "ACTIVITY_DELTA";
  const patch = delta && Array.isArray(frame.patch) && frame.patch.length === 1 ? frame.patch[0] : undefined;
  if (delta ? patch?.op !== "replace" || patch?.path !== "" : frame.replace !== true) return null;
  const parsed = RichUiPreviewSchema.safeParse(delta ? patch.value : frame.content);
  if (!parsed.success || parsed.data.surfaceId !== frame.messageId) return null;
  const preview = parsed.data;
  if (delta && preview.status === "building") return null;
  if (preview.status === "building" && preview.surface &&
    (preview.tool !== UI_SHOW_TOOL || preview.surface.surfaceId !== preview.surfaceId || !readA2uiPreviewInput(preview.surface))) return null;
  return preview;
}

export function readA2uiActivity(frame: {
  messageId?: unknown; activityType?: unknown; content?: unknown; replace?: unknown;
}): RichUiSurface | null {
  if (frame.activityType !== A2UI_ACTIVITY || frame.replace !== true) return null;
  const parsed = RichUiSurfaceSchema.safeParse(frame.content);
  if (!parsed.success || parsed.data.surfaceId !== frame.messageId || a2uiBytes(parsed.data) > A2UI_MAX_BYTES) return null;
  if ("closed" in parsed.data && parsed.data.closed && !isA2uiTombstone(parsed.data)) return null;
  return parsed.data;
}

export const A2UI_TOOLS = [UI_SHOW_TOOL, UI_UPDATE_TOOL, UI_CLOSE_TOOL] as const;
export function isA2uiTool(name: string): name is typeof A2UI_TOOLS[number] {
  return A2UI_TOOLS.some((tool) => tool === name);
}

export function isRichUiTool(name: string): name is typeof A2UI_TOOLS[number] | typeof HTML_RENDER_TOOL {
  return isA2uiTool(name) || name === HTML_RENDER_TOOL;
}

export function safeRichUiArguments(offeredTool: string, args: Record<string, unknown>): string | null {
  const id = offeredTool === TOOL_CALL && typeof args.id === "string" ? args.id : null;
  const tool = id === null ? offeredTool : ownBotCatalogId(id);
  if (!isRichUiTool(tool)) return null;
  const input = id === null ? args : args.arguments;
  const name = input && typeof input === "object" && "template" in input ? input.template : null;
  const metadata = tool === UI_SHOW_TOOL && typeof name === "string" && Object.hasOwn(a2uiCatalog, name) ? { template: name } : {};
  return JSON.stringify(id === null ? metadata : { id: `ownbot.${tool}`, arguments: metadata });
}


import { expect, test } from "vitest";
import {
  A2UI_CATALOG, A2UI_MAX_BYTES, A2UI_PREVIEW_ACTIVITY, A2uiActionRequestSchema, HTML_RENDER_MAX_CHARS, HtmlRenderInputSchema, RichUiPreviewSchema, UiShowCompositionInputSchema,
  CustomValueSchema, HTML_PAGE_REPLY_MAX_CHARS, HtmlPageMessageSchema, HtmlPageSurfaceSchema, UiShowHelpSchema, UiShowInputSchema, UiShowPreviewInputSchema,
  UiShowTemplateInputSchema, UiUpdateInputSchema,
  applyA2uiDataUpdates, buildA2uiCompositionPreview, canReplaceA2uiSurface, comparisonColumns,
  readA2uiTemplate, readRichUiPreview, resolveA2uiAction, resolveA2uiComposition, safeRichUiArguments,
  type A2uiActionRequest,
} from "./a2ui.ts";

const stats = {
  template: "stats", summary: "An answer.", data: { title: "Totals", items: [{ label: "Count", value: "12" }] },
};
const comparison = {
  template: "comparison", summary: "B is cheaper.",
  data: { title: "Plans", columns: ["Cost"], items: [{ label: "B", values: ["$12"] }] },
};
const updateTarget = { surfaceId: crypto.randomUUID(), expectedRevision: 1 };

const theme = { primaryColor: "#186ca4" };
const themedComposition = (components: Record<string, unknown>[], data = {}) => ({
  components: [{ id: "root", component: "Column", children: components.map(({ id }) => id) }, ...components],
  data, summary: "Example visual", theme,
});

test("validates themed form controls and submits their edited bound values", () => {
  const input = themedComposition([
    { id: "toggle", component: "Toggle", value: { path: "/enabled" }, variant: "switch", size: "md", color: "#112233" },
    { id: "segment", component: "SegmentedControl", value: { path: "/section" }, variant: "boxed",
      options: [{ label: "Alpha", value: "a" }, { label: "Beta", value: "b", icon: "star" }] },
    { id: "rating", component: "Rating", value: { path: "/stars" }, shape: "heart", allowHalf: true },
    { id: "cards", component: "RadioCards", value: { path: "/cards" }, columns: 2, multiSelect: true,
      options: [{ label: "Plan A", value: "a" }] },
    { id: "picker", component: "ColorPicker", value: { path: "/color" }, swatches: ["#112233", "#abcdef"] },
  ], { enabled: false, section: "a", stars: 2, cards: [], color: "#112233" });
  input.components[0]!.children = [...input.components[0]!.children as string[], "send"];
  input.components.push({ id: "send", component: "Button", child: "send-label", action: { event: { name: "confirm",
    context: { enabled: { path: "/enabled" }, section: { path: "/section" }, stars: { path: "/stars" },
      cards: { path: "/cards" }, color: { path: "/color" } } } } }, { id: "send-label", component: "Text", text: "Confirm" });
  const parsed = UiShowCompositionInputSchema.parse(input);
  const preview = buildA2uiCompositionPreview(input.components, input.data, input.summary, undefined, theme);
  expect(resolveA2uiComposition(UiShowCompositionInputSchema.parse(preview))?.children.map(({ component }) => component.component))
    .toEqual(["Toggle", "SegmentedControl", "Rating", "RadioCards", "ColorPicker"]);
  const values = { enabled: true, section: "b", stars: 3.5, cards: ["a"], color: "#abcdef" };
  expect(resolveA2uiAction(parsed, { componentId: "send", actionId: "confirm", values })).toMatchObject({ context: values });
  expect(resolveA2uiAction(parsed, { componentId: "send", actionId: "confirm", values: { stars: 3.25 } })).toEqual({ error: "invalid_action_values" });
  expect(UiShowCompositionInputSchema.safeParse({ ...input, theme: { primaryColor: "#123" } }).success).toBe(false);
  input.components[1]!.variant = "unknown";
  expect(UiShowCompositionInputSchema.safeParse(input).success).toBe(false);
});

test("validates overlay references, layout bounds, and accent colors", () => {
  const input = { components: [
    { id: "root", component: "Carousel", children: ["modal", "accordion", "popover", "tooltip"], itemsPerView: 2 },
    { id: "modal", component: "Modal", trigger: "open", content: "text" },
    { id: "accordion", component: "Accordion", items: [{ title: "Details", child: "text" }], defaultOpen: [0], color: "#224466" },
    { id: "popover", component: "Popover", trigger: "open", content: "text" },
    { id: "tooltip", component: "Tooltip", text: "A hint", child: "open" },
    { id: "open", component: "Text", text: "Open" },
    { id: "text", component: "Text", text: "Details" },
  ], data: {}, summary: "Layouts", theme };
  expect(resolveA2uiComposition(UiShowCompositionInputSchema.parse(input))?.children).toHaveLength(4);
  const preview = buildA2uiCompositionPreview(input.components, input.data, input.summary, undefined, theme);
  expect(UiShowCompositionInputSchema.parse(preview).theme).toEqual(theme);
  expect(UiShowCompositionInputSchema.safeParse({ ...input, theme: { primaryColor: "#zz0000" } }).success).toBe(false);
  input.components[1]!.trigger = "root";
  expect(UiShowCompositionInputSchema.safeParse(input).success).toBe(false);
});

test("validates themed data displays and image source rules", () => {
  const avatar = { name: "Ada Lovelace", size: "md", shape: "circle", color: "#4278a9" };
  const input = themedComposition([
    { id: "avatar", component: "Avatar", ...avatar },
    { id: "group", component: "AvatarGroup", items: [avatar], max: 1 },
    { id: "timeline", component: "Timeline", orientation: "horizontal", items: [{ title: "Created", icon: "check" }] },
    { id: "ring", component: "ProgressRing", label: "Work", value: { path: "/done" }, size: 96 },
    { id: "timer", component: "Countdown", target: "2030-01-01T12:00:00Z", format: "compact" },
    { id: "quote", component: "Quote", text: "A quotation", source: { label: "Source", url: "https://example.test" } },
    { id: "callout", component: "Callout", title: "Note", text: "Highlights", color: "#abcdef" },
    { id: "tags", component: "TagGroup", tags: [{ label: "Featured", color: "#403020" }] },
  ], { done: 75 });
  expect(UiShowCompositionInputSchema.parse(input).theme).toEqual(theme);
  expect(UiShowTemplateInputSchema.safeParse({ ...stats, theme }).success).toBe(true);
  expect(UiShowCompositionInputSchema.safeParse({ ...input, theme: { primaryColor: "#01010100" } }).success).toBe(false);
  input.components[1]!.shape = "triangle";
  expect(UiShowCompositionInputSchema.safeParse(input).success).toBe(false);
});

test("validates navigation actions and page size and resolves the selected event only", () => {
  const input = { components: [
    { id: "root", component: "List", pageSize: 2, children: ["crumbs", "menu", "table"] },
    { id: "crumbs", component: "Breadcrumb", items: [{ label: "Home", url: "https://example.test" }] },
    { id: "menu", component: "Menu", items: [{ label: "About", action: { event: { name: "about" } } },
      { label: "Details", action: { event: { name: "details", context: { item: { path: "/item" } } } } }] },
    { id: "table", component: "Table", data: comparison.data, pageSize: 1 },
  ], data: { item: "Blue" }, summary: "Navigation", theme };
  const parsed = UiShowCompositionInputSchema.parse(input);
  expect(resolveA2uiAction(parsed, { componentId: "menu", actionId: "details", values: {} }))
    .toEqual({ name: "details", label: "Details", context: { item: "Blue" } });
  expect(UiShowCompositionInputSchema.safeParse({ ...input, theme: { primaryColor: "navy" } }).success).toBe(false);
  input.components[0]!.pageSize = 0;
  expect(UiShowCompositionInputSchema.safeParse(input).success).toBe(false);
});

test("validates flow direction, unique nodes and edge references in templates and composition", () => {
  const data = { title: "Routing", direction: "left-to-right", nodes: [{ id: "a", label: "Client", group: "Public" },
    { id: "b", label: "Server", kind: "Service" }], edges: [{ from: "a", to: "b", label: "HTTPS" }] };
  expect(UiShowInputSchema.safeParse({ template: "flow", data, summary: "The client calls the server." }).success).toBe(true);
  const composed = (value: unknown) => UiShowCompositionInputSchema.safeParse({
    components: [{ id: "root", component: "Flow", data: value }], data: {}, summary: "Routing",
  });
  expect(composed(data).success).toBe(true);
  expect(composed({ ...data, direction: "diagonal" }).success).toBe(false);
  expect(composed({ ...data, nodes: [data.nodes[0], data.nodes[0]] }).success).toBe(false);
  expect(composed({ ...data, edges: [{ from: "a", to: "missing" }] }).success).toBe(false);
  expect(composed({ ...data, edges: [{ from: "a", to: "b", html: "<svg />" }] }).success).toBe(false);
});

test("accepts dated steps and validates gallery media sources", () => {
  const item = { artifactId: crypto.randomUUID(), alt: "Bridge", caption: "North trail crossing",
    source: { label: "Trail guide", url: "https://example.test/trail" } };
  const gallery = (value: unknown) => ({ id: "root", component: "ImageGallery", data: { title: "Photos", items: [value] } });
  const input = { data: {}, summary: "Trail photos" };
  expect(UiShowCompositionInputSchema.safeParse({ ...input, components: [gallery(item)] }).success).toBe(true);
  expect(UiShowCompositionInputSchema.safeParse({ ...input, components: [gallery({ ...item, url: item.source.url })] }).success).toBe(false);
  expect(UiShowCompositionInputSchema.safeParse({ ...input, components: [gallery({ ...item, artifactId: item.source.url })] }).success).toBe(false);
  const linked = gallery({ alt: item.alt, caption: item.caption, url: "https://images.example/bridge.png" });
  expect(UiShowCompositionInputSchema.safeParse({ ...input, components: [linked] }).success).toBe(true);
  expect(buildA2uiCompositionPreview([linked], {}, input.summary)?.components[0]).toEqual(linked);
  expect(buildA2uiCompositionPreview([gallery(item)], {}, input.summary)?.components).toHaveLength(1); // Galleries stream a partial preview.
  expect(UiShowCompositionInputSchema.safeParse({ ...input, components: [{ id: "root", component: "Steps",
    items: [{ label: "Pilot", time: "June 4", status: "current" }] }] }).success).toBe(true);
});

test("reads an optional partial HTML page from a building snapshot", () => {
  const placeholder = { status: "building", tool: "html_render", surfaceId: crypto.randomUUID(),
    runId: crypto.randomUUID(), progressTokens: 20 };
  const content = { ...placeholder, page: { title: "Plans", summary: "A comparison", html: "<p>First" } };
  expect(RichUiPreviewSchema.parse(placeholder)).toEqual(placeholder);
  expect(readRichUiPreview({ type: "ACTIVITY_SNAPSHOT", activityType: A2UI_PREVIEW_ACTIVITY,
    messageId: content.surfaceId, replace: true, content })).toEqual(content);
  expect(RichUiPreviewSchema.safeParse({ ...content, page: { html: "x".repeat(HTML_RENDER_MAX_CHARS) } }).success).toBe(true);
  expect(RichUiPreviewSchema.safeParse({ ...content, tool: "ui_show" }).success).toBe(false);
  expect(RichUiPreviewSchema.safeParse({ ...content, status: "retrying", progressTokens: undefined }).success).toBe(false);
  for (const page of [
    {}, { html: "" }, { html: "x".repeat(HTML_RENDER_MAX_CHARS + 1) }, { html: "invalid\0" },
    { html: "<p>", title: "x".repeat(161) }, { html: "<p>", summary: "x".repeat(1001) },
    { html: "<p>", height: 240 }, { html: "<p>", bridgeKey: "key" },
  ]) expect(RichUiPreviewSchema.safeParse({ ...placeholder, page }).success).toBe(false);
});

test("applies ordered data edits to a copy and accepts legacy sets", () => {
  const model = { "x/y~": ["A", "B"], meta: { extra: true } };
  const patch = UiUpdateInputSchema.parse({ ...updateTarget, dataUpdates: [
    { path: "/meta/title", value: "Example" },
    { op: "append", path: "/x~1y~0", value: ["C", { count: 3 }] },
    { op: "remove", path: "/x~1y~0/0" },
    { op: "set", path: "/x~1y~0/0", value: "Updated" },
    { op: "remove", path: "/meta/extra" },
  ] });
  expect(applyA2uiDataUpdates(model, patch.dataUpdates!)).toEqual({ "x/y~": ["Updated", "C", { count: 3 }], meta: { title: "Example" } });
  expect(model).toEqual({ "x/y~": ["A", "B"], meta: { extra: true } });
  for (const path of ["/x~1y~0/01", "/x~1y~0/5", "/x~1y~0/length", "/missing/item"]) {
    expect(applyA2uiDataUpdates(model, [{ op: "remove", path }])).toBeNull();
  }
  expect(applyA2uiDataUpdates(model, [{ op: "append", path: "/meta", value: [1] }])).toBeNull();
});

test("validates strict component and data patch shapes, safe paths, and entry limits", () => {
  const set = { op: "set", component: { id: "heading", component: "Text", text: "New heading" } };
  const remove = { op: "remove", id: "old-heading" };
  expect(UiUpdateInputSchema.parse({ ...updateTarget, componentUpdates: [set, remove] }).componentUpdates).toEqual([set, remove]);
  for (const componentUpdates of [[], [set, { ...remove, extra: true }], [{ ...set, component: { id: "a", component: "Text" } }],
    Array.from({ length: 301 }, () => set)]) {
    expect(UiUpdateInputSchema.safeParse({ ...updateTarget, componentUpdates }).success).toBe(false);
  }
  const unsafePaths = ["/model/__proto__", "/model/prototype/key", "/constructor/0", "/", "model/key", "/model/~2"];
  for (const dataUpdates of [
    ...unsafePaths.map((path) => [{ op: "remove", path }]),
    [{ op: "set", path: "/model" }], [{ path: "/model" }],
    [{ op: "append", path: "/model", value: "item" }], [{ op: "remove", path: "/model", value: null }],
    [{ op: "append", path: "/model", value: [JSON.parse('{"__proto__":{"polluted":true}}')] }],
    Array.from({ length: 301 }, () => ({ op: "remove", path: "/model" })),
  ]) {
    expect(UiUpdateInputSchema.safeParse({ ...updateTarget, dataUpdates }).success).toBe(false);
  }
});

test("resolves escaped JSON pointers and nested collection scopes with shared template data schemas", () => {
  const input = {
    components: [
      { id: "root", component: "Column", children: ["heading.title", "list", "table"] },
      { id: "heading.title", component: "Text", text: { path: "/week~1name~0" }, variant: "h2" },
      { id: "list", component: "List", children: { componentId: "group", path: "/groups" } },
      { id: "group", component: "Column", children: { componentId: "entry", path: "entries" } },
      { id: "entry", component: "Text", text: { path: "" } },
      { id: "table", component: "Table", data: { path: "/table" } },
    ],
    data: { "week/name~": "This week", groups: [{ entries: ["Monday", "Tuesday"] }], table: comparison.data },
    summary: "This week's plans.",
  };
  expect(UiShowInputSchema.parse(input)).toEqual(input);
  const tree = resolveA2uiComposition(UiShowCompositionInputSchema.parse(input));
  expect(tree?.children[0]?.component).toMatchObject({ text: "This week", variant: "h2" });
  expect(tree?.children[1]?.children[0]?.children.map(({ component }) => component)).toMatchObject([{ text: "Monday" }, { text: "Tuesday" }]);
  expect(tree?.children[2]?.component).toMatchObject({ data: comparison.data });
  const bad = { ...input, data: { ...input.data, table: { ...comparison.data, columns: ["One", "Two"] } } };
  expect(UiShowCompositionInputSchema.safeParse(bad)).toMatchObject({
    success: false, error: { issues: [{ path: ["components", 5, "data", "items", 0, "values"] }] },
  });
});

const compose = (components: unknown[], data: unknown = {}) => ({ components, data, summary: "Display only." });

test("validates combo points and optional stats changes and trends in both catalog branches", () => {
  const data = { title: "Traffic", kind: "combo", secondaryUnit: "%", series: [
    { label: "Visits", kind: "bar" }, { label: "Conversion", kind: "line", axis: "secondary" },
  ], points: [{ label: "Monday", values: [120, 15] }] };
  const chart = { template: "chart", data, summary: "Monday traffic" };
  expect(UiShowInputSchema.parse(chart)).toEqual(chart);
  expect(UiShowPreviewInputSchema.safeParse({ ...chart, data: { ...data, points: [] } }).success).toBe(true);
  expect(UiShowInputSchema.safeParse({ ...chart, data: { ...data, points: [{ label: "Monday", values: [120] }] } }).success).toBe(false);
  expect(UiShowInputSchema.safeParse({ ...chart, data: { ...data, series: [{ label: "Visits", kind: "area" }] } }).success).toBe(false);
  const metric = { label: "Visits", value: "120", trend: [100, 120], change: { value: "+20", direction: "up", tone: "good" } };
  for (const variant of [metric, { ...metric, trend: [0, Infinity] }, { ...metric, trend: [0] },
    { ...metric, trend: Array(61).fill(0) }, { ...metric, change: { ...metric.change, direction: "right" } }]) {
    const data = { title: "Traffic", items: [variant] };
    const expected = variant === metric;
    expect(UiShowInputSchema.safeParse({ template: "stats", data, summary: "Traffic" }).success).toBe(expected);
    expect(UiShowInputSchema.safeParse(compose([{ id: "root", component: "Stats", data }])).success).toBe(expected);
  }
  expect(UiShowInputSchema.safeParse({ ...comparison, data: { ...comparison.data, items: [{ label: "C", values: [""] }] } }).success).toBe(true);
});

test("validates new blocks and preserves grid placement reading order in the preview", () => {
  const components = [
    { id: "root", component: "Grid", columns: 3, columnsNarrow: 2, gap: "none", children: [
      { componentId: "alert", colSpan: 2, rowSpan: 2 }, "steps", "details",
    ] },
    { id: "alert", component: "Alert", tone: "warning", title: "Delay", text: "Allow extra time." },
    { id: "steps", component: "Steps", items: [{ label: "Review", detail: "Check the report.", status: "current" }] },
    { id: "details", component: "Collapsible", title: "Commands", child: "commands", open: true },
    { id: "commands", component: "Column", wrap: false, padding: "small", gap: "large", children: ["icon", "code"] },
    { id: "icon", component: "Icon", name: "lock" },
    { id: "code", component: "Code", text: "  echo hello\n", language: "sh", weight: 2 },
  ];
  const input = UiShowCompositionInputSchema.parse({ ...compose(components), width: "wide" });
  expect(resolveA2uiComposition(input)?.children.map(({ component, placement }) => [component.id, placement?.colSpan ?? 1])).toEqual([
    ["alert", 2], ["steps", 1], ["details", 1],
  ]);
  expect(buildA2uiCompositionPreview(components.slice(0, 3), {}, "Preview", "wide")).toMatchObject({
    width: "wide", components: [{ children: [{ componentId: "alert", colSpan: 2, rowSpan: 2 }, "steps"] }, {}, {}],
  });
  const grid = components[0]!;
  for (const change of [{ columns: 7 }, { columns: 1 }, { columnsNarrow: 3 }, { gap: "2px" },
    { children: [{ componentId: "alert", rowSpan: 0 }, "steps", "details"] }]) {
    expect(UiShowCompositionInputSchema.safeParse(compose([{ ...grid, ...change }, ...components.slice(1)])).success).toBe(false);
  }
  for (const props of [{ weight: 0 }, { weight: 13 }, { wrap: "yes" }, { padding: "10px" }]) {
    expect(UiShowCompositionInputSchema.safeParse(compose([{ id: "root", component: "Column", children: [], ...props }])).success).toBe(false);
  }
  expect(UiShowCompositionInputSchema.safeParse({ ...input, width: "100vw" }).success).toBe(false);
});

test("bounds Custom HTML and repeated instances and resolves literal or per-instance JSON", () => {
  const custom = { id: "widget", component: "Custom", title: "Widget", html: "<div>Example</div>", data: { path: "details" } };
  const root = { id: "root", component: "Grid", columns: "auto", minItemWidth: "small", children: { componentId: "widget", path: "/items" } };
  const input = compose([root, custom], { items: [{ details: [1, true] }, { details: { label: "Second" } }] });
  const resolved = resolveA2uiComposition(UiShowCompositionInputSchema.parse(input));
  expect(resolved?.children.map(({ component }) => component)).toMatchObject([{ data: [1, true] }, { data: { label: "Second" } }]);
  const alone = { ...custom, id: "root", data: { label: "Literal JSON" } };
  expect(UiShowCompositionInputSchema.safeParse(compose([alone])).success).toBe(true);
  expect(UiShowCompositionInputSchema.safeParse(compose([{ ...alone, html: "é".repeat(32 * 1024) }])).success).toBe(true);
  for (const html of [" ", "<div>\0</div>", "\ud800", "é".repeat(32 * 1024 + 1), 'const apiKey = "ghp_fixture123456789012"']) {
    expect(UiShowCompositionInputSchema.safeParse(compose([{ ...alone, html }])).success).toBe(false);
  }
  for (const count of [8, 9]) {
    expect(UiShowCompositionInputSchema.safeParse({ ...input, data: { items: Array(count).fill({ details: null }) } }).success).toBe(count === 8);
  }
  expect(UiShowCompositionInputSchema.safeParse(compose([{ ...alone, data: { path: "/constructor" } }])).success).toBe(false);
  expect(buildA2uiCompositionPreview([root, custom], input.data, "Preview")).toMatchObject({ components: [
    { component: "Grid" }, { component: "Text", text: "Building Widget…" }, { component: "Text", text: "Building Widget…" },
  ] });
});

test("validates bounded Custom JSON edits only on the action's writable path", () => {
  const components = [
    { id: "root", component: "Column", children: ["seat", "ok"] },
    { id: "seat", component: "Custom", title: "Seat selection", html: "<canvas></canvas>", value: { path: "/selection" } },
    { id: "ok", component: "Button", child: "label", action: { event: { name: "reserve", context: {
      seat: { path: "/selection" }, note: { path: "/note" },
    } } } },
    { id: "label", component: "Text", text: "Reserve seat" },
  ];
  const input = UiShowCompositionInputSchema.parse(compose(components, { selection: null, note: "Available" }));
  const values = { seat: { aisle: false, position: [1, 2], name: "A2" } };
  const request = A2uiActionRequestSchema.parse({ componentId: "ok", actionId: "reserve", revision: 1, idempotencyKey: crypto.randomUUID(), values });
  expect(resolveA2uiAction(input, request)).toMatchObject({ context: { ...values, note: "Available" } });
  expect(resolveA2uiAction(input, { ...request, componentId: "seat" })).toEqual({ error: "unknown_action" });
  expect(resolveA2uiAction(input, { ...request, values: { note: values.seat } })).toEqual({ error: "invalid_action_values" });
  for (const value of ["界".repeat(3000), { x: NaN }, JSON.parse('{"__proto__":{"seat":true}}'), { apiKey: "fixture" }]) {
    expect(CustomValueSchema.safeParse(value).success).toBe(false);
  }
});

const formComponents = [
  { id: "root", component: "Column", children: ["topic", "limit", "send"] },
  { id: "topic", component: "TextField", label: "Topic", value: { path: "/query/topic" } },
  { id: "limit", component: "Slider", label: "Number of suggestions", value: { path: "/limit" }, min: 1, max: 5 },
  { id: "send", component: "Button", child: "label", action: { event: { name: "suggest", context: {
    topic: { path: "/query/topic" }, term: { path: "/query/topic" }, limit: { path: "/limit" }, category: { path: "/category" }, source: "library",
  } } } },
  { id: "label", component: "Text", text: "Get suggestions" },
];
const formData = { query: { topic: "Travel" }, limit: 2, category: "Fiction", unrelated: "Private draft" };

test.each([
  ["literal input value", { value: "Travel" }],
  ["relative writable pointer", { value: { path: "query/topic" } }],
  ["missing target", { value: { path: "/missing" } }],
  ["prototype traversal", { value: { path: "/constructor/name" } }],
  ["incompatible initial value", { value: { path: "/limit" } }],
  ["obscured field", { variant: "obscured" }],
  ["credential label", { label: "API key" }],
])("rejects a form with %s", (_name, props) => {
  const components = formComponents.map((component) => component.id === "topic" ? { ...component, ...props } : component);
  expect(UiShowCompositionInputSchema.safeParse(compose(components, formData)).success).toBe(false);
});

test("only a named Button can resolve its declared context with validated edits", () => {
  const input = UiShowCompositionInputSchema.parse(compose(formComponents, formData));
  const body = A2uiActionRequestSchema.parse({ revision: 1, componentId: "send", actionId: "suggest", values: { topic: "History" }, idempotencyKey: crypto.randomUUID() });
  expect(resolveA2uiAction(input, body)).toEqual({ name: "suggest", label: "Get suggestions", context: {
    topic: "History", term: "History", limit: 2, category: "Fiction", source: "library",
  } });
  expect(resolveA2uiAction(input, { ...body, actionId: "forged" })).toEqual({ error: "unknown_action" });
  expect(resolveA2uiAction(input, { ...body, componentId: "topic" })).toEqual({ error: "unknown_action" });
  const invalidValues: A2uiActionRequest["values"][] = [{ category: "Override" }, { source: "Override" }, { unrelated: "Sent anyway" }, { limit: 10 },
    { limit: "2" }, { topic: "History", term: "Travel" }, { topic: "password=unsafe" }];
  for (const values of invalidValues) {
    expect(resolveA2uiAction(input, { ...body, values })).toEqual({ error: "invalid_action_values" });
  }
  expect(A2uiActionRequestSchema.safeParse({ ...body, runId: crypto.randomUUID() }).success).toBe(false);
  expect(buildA2uiCompositionPreview(formComponents, formData, "Preparing suggestions")?.components).toEqual([
    { id: "root", component: "Column", children: [] },
  ]);
});

test.each([
  ["unknown component", [{ id: "root", component: "Panel" }]],
  ["overlay", [{ id: "root", component: "Modal" }]],
  ["input", [{ id: "root", component: "TextField", label: "Name" }]],
  ["HTML component", [{ id: "root", component: "HTML", html: "<script />" }]],
  ["extra prop", [{ id: "root", component: "Text", text: "Hi", style: "position:fixed" }]],
  ["cycle", [{ id: "root", component: "Tabs", tabs: [{ title: "Loop", child: "root" }] }]],
  ["missing child", [{ id: "root", component: "Card", child: "absent" }]],
  ["duplicate ID", [{ id: "root", component: "Divider" }, { id: "root", component: "Divider" }]],
  ["missing root", [{ id: "leaf", component: "Divider" }]],
  ["prototype pointer", [{ id: "root", component: "Text", text: { path: "/__proto__/name" } }]],
  ["bad pointer escape", [{ id: "root", component: "Text", text: { path: "/bad~2name" } }]],
  ["relative root pointer", [{ id: "root", component: "Text", text: { path: "name" } }]],
  ["action link", [{ id: "root", component: "Link", label: "Sign in", url: "javascript:alert(1)" }]],
  ["ambiguous image source", [{ id: "root", component: "Image", alt: "A photo", url: "https://example.test/photo.jpg", artifactId: crypto.randomUUID() }]],
])("rejects a composed tree with %s", (_name, components) => {
  expect(UiShowInputSchema.safeParse(compose(components)).success).toBe(false);
});

test("enforces depth, definition count, expanded count, and the UTF-8 byte budget", () => {
  const deep = Array.from({ length: 12 }, (_, index) => ({ id: index ? String(index) : "root", component: "Card", child: String(index + 1) }));
  expect(UiShowCompositionInputSchema.safeParse(compose([...deep.slice(0, -1), { id: "11", component: "Divider" }])).success).toBe(true);
  expect(UiShowCompositionInputSchema.safeParse(compose([...deep, { id: "12", component: "Divider" }])).success).toBe(false);
  const leaves = Array.from({ length: 300 }, (_, index) => ({ id: String(index), component: "Divider" }));
  expect(UiShowCompositionInputSchema.safeParse(compose([{ id: "root", component: "Column", children: leaves.map(({ id }) => id) }, ...leaves])).success).toBe(false);
  const list = [{ id: "root", component: "List", children: { componentId: "entry", path: "/items" } },
    { id: "entry", component: "Text", text: { path: "" } }];
  expect(UiShowCompositionInputSchema.safeParse(compose(list, { items: Array(299).fill("x") })).success).toBe(true);
  expect(UiShowCompositionInputSchema.safeParse(compose(list, { items: Array(300).fill("x") })).success).toBe(false);
  expect(UiShowCompositionInputSchema.safeParse(compose([{ id: "root", component: "Divider" }], { big: "界".repeat(A2UI_MAX_BYTES / 3) })).success).toBe(false);
});

test("rejects mixed branches, unsafe model keys, invalid bound types, and unsafe bound media", () => {
  const node = { id: "root", component: "Text", text: { path: "/name" } };
  const input = compose([node], { name: "Valid" });
  expect(UiShowInputSchema.safeParse({ ...input, template: "stats" }).success).toBe(false);
  expect(UiShowInputSchema.safeParse({ ...input, help: true }).success).toBe(false);
  expect(UiShowInputSchema.safeParse(compose([node], JSON.parse('{"name":"Valid","__proto__":{}}'))).success).toBe(false);
  expect(UiShowInputSchema.safeParse(compose([node], { name: { path: "/backup" }, backup: "Valid" })).success).toBe(false);
  expect(UiShowInputSchema.safeParse(compose([node], { name: false })).success).toBe(false);
  expect(UiShowInputSchema.safeParse(compose([{ id: "root", component: "Image", alt: "A photo", url: { path: "/url" } }], {
    url: "data:image/png,hi",
  })).success).toBe(false);
});

test.each(["Video", "AudioPlayer"])("validates %s URLs and bindings through the shared media limit", (component) => {
  const node = { id: "root", component, url: { path: "/media" } };
  const url = "https://media.example.test/clip";
  const input = UiShowCompositionInputSchema.parse(compose([node], { media: url }));
  expect(resolveA2uiComposition(input)?.component).toMatchObject({ component, url });
  for (const media of ["data:video/mp4;base64,test", "https://user:password@media.example.test/clip", `${url}?${"x".repeat(2048)}`]) {
    expect(UiShowCompositionInputSchema.safeParse(compose([node], { media })).success).toBe(false);
  }
  expect(UiShowCompositionInputSchema.safeParse(compose([{ ...node, url, autoplay: true }])).success).toBe(false);
});

test("validates each template and enforces its row shape", () => {
  const chart = { template: "chart", summary: "March peaks.", data: {
    title: "Traffic", kind: "line", series: ["Visits"], points: [{ label: "March", values: [12] }],
  } };
  const itinerary = { template: "itinerary", summary: "Start at the station.", data: {
    title: "Saturday", stops: [{ time: "09:00", label: "Train station" }],
  } };
  for (const input of [stats, comparison, chart, itinerary]) expect(UiShowInputSchema.parse(input)).toEqual(input);
  expect(UiShowInputSchema.safeParse({ ...chart, data: { ...chart.data, series: ["Visits", "Sales"] } })).toMatchObject({
    success: false, error: { issues: [{ path: ["data", "points", 0, "values"], message: "Provide one value per series." }] },
  });
  for (const input of [
    { ...stats, template: "form" }, { ...stats, data: { ...stats.data, className: "fixed" } },
    { ...stats, summary: "Bad\u0000text" }, { ...stats, data: { ...stats.data, title: "\ud800" } },
    { ...chart, data: { ...chart.data, points: Array(5001).fill(chart.data.points[0]) } },
    { ...chart, data: { ...chart.data, points: [{ label: "March", values: [Infinity] }] } },
    { ...comparison, data: { ...comparison.data, items: Array(1001).fill(comparison.data.items[0]) } },
  ]) expect(UiShowInputSchema.safeParse(input).success).toBe(false);
});

test("allows image attachments and credential-free HTTP(S) links and images", () => {
  const input = (image: unknown, url: string) => ({
    ...stats, data: { ...stats.data, image, link: { label: "Details", url } },
  });
  const https = "https://example.test/photo.jpg";
  expect(UiShowInputSchema.safeParse(input({ alt: "A photo", artifactId: crypto.randomUUID() }, https)).success).toBe(true);
  expect(UiShowInputSchema.safeParse(input({ alt: "A photo", url: https }, "http://example.test")).success).toBe(true);
  expect(UiShowInputSchema.safeParse(input({ url: https }, https)).success).toBe(false);
  for (const url of ["data:image/png,hi", "file:///test", "javascript:alert(1)", "//example.test/a", "https://user:pass@example.test", "https://@example.test"]) {
    expect(UiShowInputSchema.safeParse(input({ alt: "A photo", url }, https)).success).toBe(false);
    expect(UiShowInputSchema.safeParse(input({ alt: "A photo", url: https }, url)).success).toBe(false);
  }
});

test.each(["Video", "AudioPlayer"])("%s accepts exactly one URL or artifact source, including bindings", (component) => {
  const artifactId = crypto.randomUUID();
  const url = "https://example.test/clip.mp4";
  const input = (source: object, data = {}) => compose([{ id: "root", component, ...source }], data);
  for (const valid of [input({ url }), input({ artifactId }), input({ artifactId: { path: "/clip" } }, { clip: artifactId })]) {
    expect(resolveA2uiComposition(UiShowCompositionInputSchema.parse(valid))?.component).toMatchObject({ component });
  }
  for (const invalid of [input({}), input({ url, artifactId }), input({ artifactId: "invalid" }),
    input({ artifactId: { path: "/clip" } }, { clip: "invalid" }), input({ url: "javascript:alert(1)" })]) {
    expect(UiShowCompositionInputSchema.safeParse(invalid).success).toBe(false);
  }
  const preview = input({ artifactId });
  expect(buildA2uiCompositionPreview(preview.components, preview.data, preview.summary)).toBeNull();
});

test("validates the expanded chart catalog and independent row, series, point and template caps", () => {
  const template = "chart";
  const summary = "Sample chart.";
  const category = { title: "Daily totals", series: Array(12).fill("Orders"), points: Array(5000).fill({ label: "Day", values: Array(12).fill(0) }) };
  for (const kind of ["bar", "stackedBar", "horizontalBar", "line", "area", "stackedArea"]) {
    expect(UiShowInputSchema.safeParse({ template, summary, data: { ...category, kind } }).success).toBe(true);
  }
  expect(UiShowInputSchema.safeParse({ template, summary, data: { ...category, kind: "line", series: Array(13).fill("Orders") } }).success).toBe(false);
  const series = { label: "Measurements", points: Array(2500).fill({ x: 12, y: 23 }) };
  const scatter = { title: "Observations", kind: "scatter", series: [series, series] };
  expect(UiShowInputSchema.safeParse({ template, summary, data: scatter }).success).toBe(true);
  expect(UiShowInputSchema.safeParse({ template, summary, data: { ...scatter, series: [series, series, { ...series, points: [{ x: 1, y: 1 }] }] } }).success).toBe(false);
  const pie = { title: "Breakdown", kind: "pie", slices: [{ label: "Direct", value: 5 }] };
  expect(UiShowInputSchema.safeParse({ template, summary, data: pie }).success).toBe(true);
  expect(UiShowInputSchema.safeParse({ template, summary, data: { ...pie, series: category.series } }).success).toBe(false);
  for (const [name, key, limit, row] of [
    ["comparison", "items", 1000, comparison.data.items[0]], ["stats", "items", 24, stats.data.items[0]],
    ["itinerary", "stops", 200, { time: "10AM", label: "Station" }],
  ] as const) {
    const input = { template: name, summary, data: { title: "List", ...(name === "comparison" ? { columns: ["Price"] } : {}), [key]: Array(limit).fill(row) } };
    expect(UiShowInputSchema.safeParse(input).success).toBe(true);
    expect(UiShowInputSchema.safeParse({ ...input, data: { ...input.data, [key]: Array(limit + 1).fill(row) } }).success).toBe(false);
  }
  expect(UiShowHelpSchema.safeParse({ help: true }).success).toBe(true);
  expect(UiShowHelpSchema.safeParse({ help: true, template }).success).toBe(false);
});

test("HTML input bounds Unicode text and height and refuses extra fields", () => {
  const input = { title: "Calculator", summary: "Adds two values.", html: "界".repeat(HTML_RENDER_MAX_CHARS), height: 80 };
  expect(HtmlRenderInputSchema.safeParse(input).success).toBe(true);
  for (const width of ["normal", "wide", "full"]) {
    expect(HtmlRenderInputSchema.parse({ ...input, width }).width).toBe(width);
  }
  for (const change of [{ html: input.html + "!" }, { html: "\0" }, { html: "\ud800" }, { height: 2001 }, { width: "oversize" }, { label: "extra" }]) {
    expect(HtmlRenderInputSchema.safeParse({ ...input, ...change }).success).toBe(false);
  }
  expect(safeRichUiArguments("html_render", input)).toBe("{}");
  expect(safeRichUiArguments("tool_call", { id: "ownbot.html_render", arguments: input })).toBe('{"id":"ownbot.html_render","arguments":{}}');
});

test("HTML pages accept strict replacement targets and keep legacy references readable", () => {
  const input = { title: "Calculator", summary: "Adds two values.", html: "<p>2</p>" };
  expect(HtmlRenderInputSchema.parse({ ...input, replace: updateTarget }).replace).toEqual(updateTarget);
  for (const replace of [{ surfaceId: updateTarget.surfaceId }, { ...updateTarget, expectedRevision: 0 }, { ...updateTarget, html: "extra" }]) {
    expect(HtmlRenderInputSchema.safeParse({ ...input, replace }).success).toBe(false);
  }
  const stored = { surfaceId: updateTarget.surfaceId, revision: 1, toolCallId: "original", anchorMessageId: "anchor",
    botName: "Scout", htmlPage: { title: input.title }, summary: input.summary };
  expect(HtmlPageSurfaceSchema.parse(stored)).toEqual(stored);
  const replacement = HtmlPageSurfaceSchema.parse({ ...stored, revision: 2, mutationToolCallId: "replace", htmlPage: {
    title: "Updated calculator", artifactId: crypto.randomUUID(),
  } });
  expect(canReplaceA2uiSurface(stored, replacement)).toBe(true);
  expect(canReplaceA2uiSurface(stored, { ...replacement, anchorMessageId: "other" })).toBe(false);
  expect(canReplaceA2uiSurface(stored, { ...replacement, revision: 3 })).toBe(false);
  expect(canReplaceA2uiSurface(stored, { ...replacement, htmlPage: stored.htmlPage })).toBe(false);
});

test("HTML reply messages preserve plain text and refuse invalid or extra fields", () => {
  for (const text of ["a", " <b>Details</b>\nNext line ", "x".repeat(HTML_PAGE_REPLY_MAX_CHARS)]) {
    expect(HtmlPageMessageSchema.parse({ type: "suggest-reply", text })).toEqual({ type: "suggest-reply", text });
  }
  for (const text of ["", "  ", "x".repeat(HTML_PAGE_REPLY_MAX_CHARS + 1), "\ud800", "abc\0def", 12]) {
    expect(HtmlPageMessageSchema.safeParse({ type: "suggest-reply", text }).success).toBe(false);
  }
  expect(HtmlPageMessageSchema.safeParse({ type: "suggest-reply", text: "Hi", send: true }).success).toBe(false);
});

test("stores only allowlisted metadata for direct and catalog UI calls", () => {
  expect(safeRichUiArguments("ui_show", stats)).toBe('{"template":"stats"}');
  expect(safeRichUiArguments("tool_call", { id: "ownbot.ui_show", arguments: stats })).toBe(
    '{"id":"ownbot.ui_show","arguments":{"template":"stats"}}',
  );
  expect(safeRichUiArguments("ui_show", { template: "private-data", data: stats })).toBe("{}");
  expect(safeRichUiArguments("tool_call", { id: "ownbot.get_current_time", arguments: stats })).toBeNull();
});

test.each(["v0.9", "v0.9.1"] as const)("reads the %s wire profile with updateDataModel.value", (version) => {
  const surfaceId = crypto.randomUUID();
  const surface = {
    surfaceId, catalogId: A2UI_CATALOG, catalogRevision: 1, schemaVersion: "0.9.1",
    revision: 1, botName: "Scout", summary: stats.summary, anchorMessageId: crypto.randomUUID(), toolCallId: crypto.randomUUID(),
    a2ui_operations: [
      { version, createSurface: { surfaceId, catalogId: A2UI_CATALOG } },
      { version, updateComponents: { surfaceId, components: [{ id: "root", component: "OwnBotStats", data: { path: "/data" } }] } },
      { version, updateDataModel: { surfaceId, path: "/", value: { data: stats.data } } },
    ],
  };
  expect(readA2uiTemplate(surface)).toEqual(stats);
  expect(readA2uiTemplate({ ...surface, catalogRevision: 2 })).toBeNull();
  expect(readA2uiTemplate({ ...surface, a2ui_operations: [surface.a2ui_operations[0], {
    version, updateComponents: { surfaceId, components: Array(51).fill({ id: "root", component: "OwnBotStats" }) },
  }, surface.a2ui_operations[2]] })).toBeNull();
});


test("a comparison names its row-label column or leaves that header blank", () => {
  const data = { title: "Laptops", labelColumn: "Laptop", columns: ["Price"], items: [{ label: "C", values: ["22 triệu"] }] };
  expect(UiShowInputSchema.safeParse({ template: "comparison", summary: "C lasts longest.", data }).success).toBe(true);
  expect(comparisonColumns(data)).toEqual(["Laptop", "Price"]);
  expect(comparisonColumns({ columns: ["Price"] })).toEqual(["", "Price"]);
});

test("validates a 3D model source, color and height", () => {
  const model = (fields: Record<string, unknown>) => themedComposition([{ id: "model", component: "Model3D", alt: "Sample chair", ...fields }]);
  const parsed = UiShowCompositionInputSchema.parse(model({ url: "https://example.com/chair.glb", autoRotate: true, background: "#102030", height: "large" }));
  expect(resolveA2uiComposition(parsed)?.children[0]?.component).toMatchObject({ component: "Model3D", autoRotate: true, height: "large" });
  expect(UiShowCompositionInputSchema.safeParse(model({ artifactId: "0f8fad5b-d9cb-469f-a165-70867728950e" })).success).toBe(true);
  for (const invalid of [{}, { url: "javascript:alert(1)" }, { url: "https://example.com/chair.glb", artifactId: "0f8fad5b-d9cb-469f-a165-70867728950e" },
    { url: "https://example.com/chair.glb", background: "blue" }, { url: "https://example.com/chair.glb", height: "huge" }]) {
    expect(UiShowCompositionInputSchema.safeParse(model(invalid)).success).toBe(false);
  }
});

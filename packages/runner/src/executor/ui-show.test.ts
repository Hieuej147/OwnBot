import { expect, test, vi } from "vitest";
import {
  A2UI_ACTIVITY, A2UI_CATALOG, A2UI_MAX_BYTES, A2UI_MAX_SURFACES, HTML_RENDER_ARGUMENT_MAX_BYTES, HTML_RENDER_MAX_BYTES,
  HTML_RENDER_MAX_CHARS, UI_SHOWN_NOTE, UI_SHOW_ARGUMENT_MAX_BYTES, UiShowCompositionInputSchema, readA2uiSurfaceInput, readA2uiTemplate,
  readRichUiPreview, resolveA2uiComposition, type A2uiSurface, type RichUiPreview,
} from "@ownbot/contracts";
import { FakeArtifactStore } from "@ownbot/adapters";
import { getArtifact, getThreadSurface, type Db } from "@ownbot/db";
import { createUiShowRun } from "./ui-show.ts";
import { createRichUiPreview, richUiPreviewFrame } from "./rich-ui-preview.ts";
import { uiShowHelp } from "./ui-show-help.ts";

const input = { template: "stats", data: { title: "Totals", items: [{ label: "Count", value: "12" }] }, summary: "Count is 12." };
const userId = crypto.randomUUID();
const threadId = crypto.randomUUID();
vi.mock("@ownbot/db", async (load) => ({ ...await load<typeof import("@ownbot/db")>(), getThreadSurface: vi.fn(), getArtifact: vi.fn() }));
const run = (store?: FakeArtifactStore) => createUiShowRun({
  db: {} as never, userId, threadId, botName: "Scout",
  ...(store ? { pages: {
    store, maxBytes: HTML_RENDER_MAX_BYTES, botId: crypto.randomUUID(), threadId, runId: crypto.randomUUID(), signal: new AbortController().signal,
  } } : {}),
});

test("repairs only top-level rich UI containers and leaves JSON-looking text intact", async () => {
  const ui = run();
  const anchor = crypto.randomUUID();
  const composed = {
    components: JSON.stringify([{ id: "root", component: "Text", text: '{"keep":"text"}' }]),
    data: "{}",
    summary: '{"summary":"text"}',
  };
  const callId = crypto.randomUUID();
  ui.begin(callId, JSON.stringify(composed));
  expect(await ui.show(callId, anchor, composed)).toMatchObject({ status: "shown" });
  const surface = ui.take(callId, true)!.frame.content as A2uiSurface;
  expect(readA2uiSurfaceInput(surface)).toEqual({
    components: JSON.parse(composed.components), data: {}, summary: composed.summary,
  });
  expect(typeof composed.data).toBe("string");

  const template = { ...input, data: JSON.stringify(input.data) };
  ui.begin("template", JSON.stringify(template));
  expect(await ui.show("template", anchor, template)).toMatchObject({ status: "shown" });
  expect(readA2uiSurfaceInput(ui.take("template", true)!.frame.content as A2uiSurface)).toEqual(input);
});

test("failed coercion reports the original issues and unknown values get schema choices", async () => {
  const ui = run();
  const anchor = crypto.randomUUID();
  for (const [callId, data] of [
    ["invalid-shape", JSON.stringify({ items: [] })],
    ["nested-json", JSON.stringify({ ...input.data, items: JSON.stringify(input.data.items) })],
  ] as const) {
    const bad = { ...input, data };
    ui.begin(callId, JSON.stringify(bad));
    expect(await ui.show(callId, anchor, bad)).toMatchObject({
      code: "invalid_arguments", issues: [{ path: ["data"], code: "invalid_type", message: "Expected object, received string" }],
    });
  }
  const bad = { ...input, template: "private model text" };
  ui.begin("template", JSON.stringify(bad));
  const rejected = await ui.show("template", anchor, bad);
  expect(rejected).toMatchObject({ code: "invalid_arguments", issues: [
    { path: ["template"], message: expect.stringContaining('"stats"') },
  ] });
  expect(JSON.stringify(rejected)).not.toContain(bad.template);

  const tooLarge = { ...input, data: JSON.stringify({ title: "x".repeat(UI_SHOW_ARGUMENT_MAX_BYTES) }) };
  expect(ui.begin("oversized", JSON.stringify(tooLarge))).toMatchObject({ code: "invalid_arguments" });
});

test("preview emits closed rows, strips artifact images, and stops at a secret", () => {
  const frames: unknown[] = [];
  let time = 0;
  const preview = createRichUiPreview({ runId: crypto.randomUUID(), botName: "Scout", allowed: () => true,
    publish: (frame) => frames.push(frame), now: () => time });
  preview.ingest("source-id", "ui_show", "");
  time += 100;
  preview.ingest("source-id", "ui_show", '{"template":"comparison","data":{"title":"Plans","columns":["Price"],"items":[');
  time += 100;
  preview.ingest("source-id", "ui_show", JSON.stringify({ label: "Basic", values: ["Free"], image: { alt: "Logo", artifactId: crypto.randomUUID() } }));
  expect(frames).toHaveLength(3);
  expect(frames[0]).toMatchObject({ status: "building" });
  expect(JSON.stringify(frames[1])).toContain('"items":[]');
  expect(JSON.stringify(frames[2])).toContain('"Basic"');
  expect(JSON.stringify(frames)).not.toContain("artifactId");
  expect(JSON.stringify(frames)).not.toContain("source-id");
  preview.ingest("source-id", "ui_show", ',{"label":"api_key=credential-value","values":["Plus"]}');
  expect(JSON.stringify(frames)).not.toContain("credential-value");
  expect(frames.at(-1)).toMatchObject({ status: "removed" });
  preview.close();
});

test.each([
  ["oversized", "á".repeat(UI_SHOW_ARGUMENT_MAX_BYTES)],
  ["too deep", '{"x":'.repeat(17)],
  ["malformed", '{"template" ,'],
])("a %s stream is discarded and cannot reuse the same call key", (_reason, delta) => {
  const publish = vi.fn();
  const preview = createRichUiPreview({ runId: crypto.randomUUID(), botName: "Scout", allowed: () => true, publish });
  preview.ingest("bad", "ui_show", "");
  preview.ingest("bad", "ui_show", delta);
  preview.ingest("bad", "ui_show", JSON.stringify(input));
  expect(publish.mock.calls.map(([event]) => event.status)).toEqual(["building", "removed"]);
  preview.close();
});

test("throttles snapshots across calls and keeps script source off the stream", async () => {
  vi.useFakeTimers({ toFake: ["setTimeout", "clearTimeout", "performance"] });
  const frames: RichUiPreview[] = [];
  const preview = createRichUiPreview({ runId: crypto.randomUUID(), botName: "Scout", allowed: () => true, publish: (event) => frames.push(event) });
  try {
    preview.ingest("html", "html_render", "");
    preview.ingest("html", "html_render", '{"title":"Calculator","html":"<script>' + "x".repeat(90));
    preview.ingest("ui", "ui_show", "");
    await vi.advanceTimersByTimeAsync(99);
    expect(frames).toHaveLength(1);
    await vi.advanceTimersByTimeAsync(1);
    expect(frames.at(-1)).toMatchObject({ status: "building", tool: "html_render", progressTokens: 20 });
    await vi.advanceTimersByTimeAsync(100);
    expect(frames.at(-1)).toMatchObject({ status: "building", tool: "ui_show" });
    expect(JSON.stringify(frames)).not.toContain("<script>");
  } finally {
    preview.close();
    vi.useRealTimers();
  }
});

test("a streamed HTML replacement releases its placeholder and keeps its script private", () => {
  const publish = vi.fn();
  const preview = createRichUiPreview({ runId: crypto.randomUUID(), botName: "Scout", allowed: () => true, publish });
  const replacement = { title: "Calculator", summary: "Updated results.", html: "<script>render()</script>",
    replace: { surfaceId: crypto.randomUUID(), expectedRevision: 1 } };
  try {
    preview.ingest("page", "html_render", '{"title":"Calculator","html":"<script>');
    expect(publish.mock.calls[0]?.[0]).toMatchObject({ status: "building", tool: "html_render" });
    preview.ingest("page", "html_render", `render()</script>","replace":{"surfaceId":${JSON.stringify(replacement.replace.surfaceId)}`);
    expect(publish.mock.calls.map(([frame]) => frame.status)).toEqual(["building", "removed"]);
    expect(preview.claim("html_render", "html_render", replacement, true)).toBeUndefined();
    expect(JSON.stringify(publish.mock.calls)).not.toContain("<script>");
  } finally { preview.close(); }
});

test("reads split escaped strings and paints closed points in an open scatter series", () => {
  const frames: RichUiPreview[] = [];
  let time = 0;
  const preview = createRichUiPreview({ runId: crypto.randomUUID(), botName: "Scout", allowed: () => true,
    now: () => time, publish: (event) => frames.push(event) });
  preview.ingest("scatter", "ui_show", "");
  time += 100;
  preview.ingest("scatter", "ui_show", '{"template":"chart","data":{"kind":"scatter","title":"Measures","series":[{"label":"East\\');
  time += 100;
  preview.ingest("scatter", "ui_show", '" coast","points":[{"x":1,"y":2},{"x":3,"y":');
  expect(frames.at(-1)).toMatchObject({ status: "building", surface: {
    a2ui_operations: [expect.anything(), expect.anything(), { version: "v0.9", updateDataModel: {
      path: "/", surfaceId: expect.any(String),
      value: { data: { title: "Measures", kind: "scatter", series: [{ label: 'East" coast', points: [{ x: 1, y: 2 }] }] } },
    } }],
  } });
  preview.close();
});

test("previews complete composed subtrees while the components array is open", () => {
  const frames: RichUiPreview[] = [];
  let time = 0;
  const preview = createRichUiPreview({ runId: crypto.randomUUID(), botName: "Scout", allowed: () => true,
    now: () => time, publish: (event) => frames.push(event) });
  try {
    preview.ingest("compose", "tool_call", '{"id":"ownbot.ui_show","arguments":{');
    time += 100;
    preview.ingest("compose", "tool_call", '"data":{"message":"First metric"},"components":[' +
      '{"id":"root","component":"Column","children":["text","image","unwritten"]},' +
      '{"id":"text","component":"Text","text":{"path":"/message"}},' +
      JSON.stringify({ id: "image", component: "Image", alt: "Attachment", artifactId: crypto.randomUUID() }) + ",");
    const last = frames.at(-1)!;
    expect(readRichUiPreview(richUiPreviewFrame(last))).toEqual(last);
    expect(last).toMatchObject({ status: "building", surface: {
      a2ui_operations: [expect.anything(), { updateComponents: { components: [
        { id: "root", component: "Column", children: ["text"] },
        { id: "text", component: "Text", text: "First metric" },
      ] } }, { updateDataModel: { value: {} } }],
    } });
    expect(JSON.stringify(last)).not.toContain("artifactId");
  } finally {
    preview.close();
  }
});

test("previews closed collection items while the composed model is streaming", () => {
  const frames: RichUiPreview[] = [];
  let time = 0;
  const preview = createRichUiPreview({ runId: crypto.randomUUID(), botName: "Scout", allowed: () => true,
    now: () => time, publish: (event) => frames.push(event) });
  try {
    preview.ingest("compose", "ui_show", "");
    time += 100;
    preview.ingest("compose", "ui_show", '{"components":[' +
      '{"id":"root","component":"List","children":{"path":"/items","componentId":"row"}},' +
      '{"id":"row","component":"Text","text":{"path":"label"}}],"data":{"items":[{"label":"First item"},{"label":"unfinished');
    expect(frames.at(-1)).toMatchObject({ status: "building", surface: {
      a2ui_operations: [expect.anything(), { updateComponents: { components: [
        { id: "root", component: "List", children: ["row"] },
        { id: "row", component: "Text", text: "First item" },
      ] } }, expect.anything()],
    } });
    expect(JSON.stringify(frames.at(-1))).not.toContain("unfinished");
  } finally {
    preview.close();
  }
});

test("streams combo points and paints a Custom placeholder without publishing its source", () => {
  const frames: RichUiPreview[] = [];
  let time = 0;
  const preview = createRichUiPreview({ runId: crypto.randomUUID(), botName: "Scout", allowed: () => true,
    now: () => time, publish: (event) => frames.push(event) });
  try {
    preview.ingest("combo", "ui_show", "");
    time += 100;
    preview.ingest("combo", "ui_show", '{"template":"chart","width":"wide","data":{"title":"Orders","kind":"combo","secondaryUnit":"%",' +
      '"series":[{"label":"Units","kind":"bar"},{"label":"Growth","kind":"line","axis":"secondary"}],' +
      '"points":[{"label":"Monday","values":[12,8]},{"label":"Tuesday');
    expect(frames.at(-1)).toMatchObject({ status: "building", surface: { width: "wide", a2ui_operations: [
      expect.anything(), expect.anything(), { updateDataModel: { value: { data: { secondaryUnit: "%", points: [{ label: "Monday", values: [12, 8] }] } } } },
    ] } });

    time += 100;
    preview.ingest("custom", "ui_show", "");
    time += 100;
    preview.ingest("custom", "ui_show", '{"components":[{"id":"root","component":"Custom","title":"Seat map","html":"<script>');
    const last = frames.at(-1)!;
    expect(readRichUiPreview(richUiPreviewFrame(last))).toEqual(last);
    expect(last).toMatchObject({ status: "building", surface: { a2ui_operations: [expect.anything(), { updateComponents: {
      components: [{ component: "Text", text: "Building Seat map…" }],
    } }, expect.anything()] } });
    time += 100;
    preview.ingest("custom", "ui_show", 'window.render()</script>"}],"data":{},"summary":"Seat map"}');
    expect(JSON.stringify(frames)).not.toContain("<script>");
  } finally {
    preview.close();
  }
});

test("stages Custom bound data through the existing update path and rejects invalid HTML", async () => {
  const ui = run();
  const anchorMessageId = crypto.randomUUID();
  const block = { id: "root", component: "Custom", title: "Map", html: "<canvas></canvas>", data: { path: "/map" } };
  const payload = { components: [block], data: { map: { seats: 3 } }, summary: "Seat map." };
  const call = crypto.randomUUID();
  ui.begin(call, JSON.stringify(payload));
  const receipt = await ui.show(call, anchorMessageId, payload);
  expect(receipt).toMatchObject({ status: "shown" });
  const surface = ui.take(call, true)!.frame.content as A2uiSurface;
  vi.mocked(getThreadSurface).mockResolvedValue({ anchorMessageId, surface, currentContext: true });
  const update = { surfaceId: surface.surfaceId, expectedRevision: 1, dataUpdates: [{ path: "/map/seats", value: 4 }] };
  const updateCall = crypto.randomUUID();
  ui.begin(updateCall, JSON.stringify(update));
  expect(await ui.update(updateCall, update)).toMatchObject({ status: "shown", revision: 2 });
  expect(readA2uiSurfaceInput(ui.take(updateCall, true)!.frame.content as A2uiSurface)).toEqual({ ...payload, data: { map: { seats: 4 } } });

  for (const html of ["é".repeat(32_769), "<script>\0</script>"]) {
    const refused = { ...payload, components: [{ ...block, html }] };
    const call = crypto.randomUUID();
    ui.begin(call, JSON.stringify(refused));
    expect(await ui.show(call, anchorMessageId, refused)).toMatchObject({ code: "invalid_arguments" });
    expect(ui.take(call, false)).toBeUndefined();
  }
});

test("stages a composed surface with independent v0.9 component and model operations", async () => {
  const ui = run();
  const toolCallId = crypto.randomUUID();
  const anchorMessageId = crypto.randomUUID();
  const composed = uiShowHelp.composition.examples[0]!;
  const surfaceId = crypto.randomUUID();
  expect(ui.begin(toolCallId, JSON.stringify(composed), UI_SHOW_ARGUMENT_MAX_BYTES, surfaceId)).toBeUndefined();
  expect(await ui.show(toolCallId, anchorMessageId, composed)).toEqual({ surfaceId, revision: 1, status: "shown", note: UI_SHOWN_NOTE });
  const frame = ui.take(toolCallId, true)!.frame;
  expect(frame).toEqual({
    type: "ACTIVITY_SNAPSHOT", messageId: surfaceId, activityType: A2UI_ACTIVITY, replace: true,
    content: { surfaceId, anchorMessageId, toolCallId, revision: 1, summary: composed.summary, width: composed.width,
      catalogId: A2UI_CATALOG, catalogRevision: 1, schemaVersion: "0.9.1", botName: "Scout",
      a2ui_operations: [
        { version: "v0.9", createSurface: { surfaceId, catalogId: A2UI_CATALOG } },
        { version: "v0.9", updateComponents: { surfaceId, components: composed.components } },
        { version: "v0.9", updateDataModel: { surfaceId, path: "/", value: composed.data } },
      ],
    },
  });
  expect(readA2uiSurfaceInput(frame.content as A2uiSurface)).toEqual(composed);
  for (const example of uiShowHelp.composition.examples) {
    expect(resolveA2uiComposition(UiShowCompositionInputSchema.parse(example))).not.toBeNull();
  }
});

test("stages a themed composition with overlay and accordion references", async () => {
  const ui = run();
  const toolCallId = crypto.randomUUID();
  const surfaceId = crypto.randomUUID();
  const theme = { primaryColor: "#336699" };
  const input = { data: {}, summary: "Details", theme, components: [
    { id: "root", component: "Modal", trigger: "trigger", content: "body" },
    { id: "trigger", component: "Text", text: "Open" },
    { id: "body", component: "Accordion", items: [{ title: "More", child: "note" }], defaultOpen: [0] },
    { id: "note", component: "Text", text: "Release notes", color: "#225588" },
  ] };
  const args = JSON.stringify(input);
  ui.begin(toolCallId, args, UI_SHOW_ARGUMENT_MAX_BYTES, surfaceId);
  expect(await ui.show(toolCallId, crypto.randomUUID(), input)).toMatchObject({ surfaceId, status: "shown" });
  const committed = ui.take(toolCallId, true)!.frame.content as A2uiSurface;
  expect(committed.a2ui_operations[0]).toMatchObject({ createSurface: { theme } });
  expect(readA2uiSurfaceInput(committed)).toEqual(input);
});

test("documented pattern examples use valid compositions and draft-only follow-ups", () => {
  for (const example of uiShowHelp.patterns.examples) {
    expect(resolveA2uiComposition(UiShowCompositionInputSchema.parse(example))).not.toBeNull();
  }
  expect(uiShowHelp.patterns.examples[0]?.components).toContainEqual(expect.objectContaining({
    component: "FollowUpChips", items: expect.arrayContaining([{ label: "Sunday hours", reply: "Which one is open on Sunday?" }]),
  }));
});

test("checks revision and ownership and validates the resulting surface before staging an update", async () => {
  const ui = run();
  const showCall = crypto.randomUUID();
  const anchorMessageId = crypto.randomUUID();
  const original = {
    components: [{ id: "root", component: "Text", text: { path: "/rows/0/a~1b" } }],
    data: { rows: [{ "a/b": "Original" }] }, summary: "Original summary.",
  };
  ui.begin(showCall, JSON.stringify(original));
  const { surfaceId } = await ui.show(showCall, anchorMessageId, original) as { surfaceId: string };
  let surface = ui.take(showCall, true)!.frame.content as A2uiSurface;
  vi.mocked(getThreadSurface).mockImplementation(async (_db, scope) =>
    scope.userId === userId && scope.threadId === threadId && scope.surfaceId === surfaceId
      ? { anchorMessageId, surface, currentContext: true } : undefined);
  const patch = { surfaceId, expectedRevision: 1, dataUpdates: [{ path: "/rows/0/a~1b", value: "Updated" }] };
  const update = async (args: object, runner = ui) => {
    const callId = crypto.randomUUID();
    runner.begin(callId, JSON.stringify(args));
    const result = await runner.update(callId, args);
    const frame = runner.take(callId, !("code" in result))?.frame;
    return { result, frame };
  };
  expect((await update({ ...patch, expectedRevision: 2 })).result).toMatchObject({ code: "revision_conflict" });
  for (const foreign of [{ userId: crypto.randomUUID(), threadId }, { userId, threadId: crypto.randomUUID() }]) {
    const other = createUiShowRun({ db: {} as Db, ...foreign, botName: "Scout" });
    expect(await update(patch, other)).toEqual({ result: expect.objectContaining({ code: "not_found" }), frame: undefined });
  }
  expect((await update({ ...patch, dataUpdates: [{ path: "/rows/0/__proto__/bad", value: true }] })).result).toMatchObject({ code: "invalid_arguments" });
  const updated = await update({ ...patch, dataUpdates: JSON.stringify(patch.dataUpdates) });
  expect(updated.result).toEqual({ surfaceId, revision: 2, status: "shown", note: UI_SHOWN_NOTE });
  surface = updated.frame!.content as A2uiSurface;
  expect(surface).toMatchObject({ anchorMessageId, toolCallId: showCall, a2ui_operations: [
    expect.anything(), expect.anything(), expect.anything(),
    { version: "v0.9", updateDataModel: { surfaceId, path: "/rows/0/a~1b", value: "Updated" } },
  ] });
  expect(readA2uiSurfaceInput(surface)).toEqual({ ...original, data: { rows: [{ "a/b": "Updated" }] } });
  expect((await update({ ...patch, expectedRevision: 2, dataUpdates: [{ path: "/rows/0/a~1b", value: 12 }] })).result)
    .toMatchObject({ code: "invalid_arguments" });
  const componentUpdate = await update({ surfaceId, expectedRevision: 2, components: [{ id: "root", component: "Text", text: "Done" }] });
  expect(componentUpdate.result).toEqual({ surfaceId, revision: 3, status: "shown", note: UI_SHOWN_NOTE });
  expect(readA2uiSurfaceInput(componentUpdate.frame!.content as A2uiSurface)).toEqual({
    ...original, data: { rows: [{ "a/b": "Updated" }] }, components: [{ id: "root", component: "Text", text: "Done" }],
  });
});

test("commits component and data patches together only when the final composition is valid", async () => {
  const ui = run();
  const showCall = crypto.randomUUID();
  const anchorMessageId = crypto.randomUUID();
  const original = {
    components: [
      { id: "root", component: "Column", children: ["old", "heading"] },
      { id: "old", component: "Text", text: "Old" },
      { id: "heading", component: "Text", text: { path: "/rows/0" } },
    ], data: { rows: ["First", "Second"], extra: true }, summary: "Example visual.",
  };
  ui.begin(showCall, JSON.stringify(original));
  const receipt = await ui.show(showCall, anchorMessageId, original);
  expect(receipt).toMatchObject({ status: "shown", revision: 1 });
  const surface = ui.take(showCall, true)!.frame.content as A2uiSurface;
  vi.mocked(getThreadSurface).mockResolvedValue({ anchorMessageId, surface, currentContext: true });
  const patch = { surfaceId: surface.surfaceId, expectedRevision: 1, dataUpdates: [
    { op: "append", path: "/rows", value: ["Third"] }, { op: "remove", path: "/rows/0" }, { op: "remove", path: "/extra" },
  ] };
  const ignore = { op: "remove", id: "old" };
  const broken = { ...patch, componentUpdates: [ignore] };
  const invalidCall = crypto.randomUUID();
  ui.begin(invalidCall, JSON.stringify(broken));
  expect(await ui.update(invalidCall, broken)).toMatchObject({ code: "invalid_arguments", retriesLeft: 2 });
  expect(ui.take(invalidCall, true)).toBeUndefined();
  expect(readA2uiSurfaceInput(surface)).toEqual(original);

  const root = { id: "root", component: "Column", children: ["heading", "added"] };
  const added = { id: "added", component: "Text", text: { path: "/rows/1" } };
  const update = { ...patch, componentUpdates: [ignore, { op: "set", component: root }, { op: "set", component: added }] };
  const brokenBinding = { ...update, dataUpdates: [{ op: "remove", path: "/rows/1" }] };
  const invalidBindingCall = crypto.randomUUID();
  ui.begin(invalidBindingCall, JSON.stringify(brokenBinding));
  expect(await ui.update(invalidBindingCall, brokenBinding)).toMatchObject({ code: "invalid_arguments" });
  expect(ui.take(invalidBindingCall, false)).toBeUndefined();

  const call = crypto.randomUUID();
  ui.begin(call, JSON.stringify(update));
  expect(await ui.update(call, update)).toMatchObject({ status: "shown", revision: 2 });
  const committed = ui.take(call, true)!.frame.content as A2uiSurface;
  expect(committed).toMatchObject({ surfaceId: surface.surfaceId, mutationToolCallId: call, revision: 2 });
  expect(readA2uiSurfaceInput(committed)).toEqual({ ...original, components: [root, original.components[2], added], data: { rows: ["Second", "Third"] } });
});

test("appends and removes template rows under /data", async () => {
  const ui = run();
  const showCall = crypto.randomUUID();
  const anchorMessageId = crypto.randomUUID();
  ui.begin(showCall, JSON.stringify(input));
  await ui.show(showCall, anchorMessageId, input);
  const surface = ui.take(showCall, true)!.frame.content as A2uiSurface;
  vi.mocked(getThreadSurface).mockResolvedValue({ anchorMessageId, surface, currentContext: true });
  const items = [{ label: "Count", value: "13" }];
  const patch = { surfaceId: surface.surfaceId, expectedRevision: 1, dataUpdates: [
    { op: "append", path: "/data/items", value: items }, { op: "remove", path: "/data/items/0" },
  ] };
  const call = crypto.randomUUID();
  ui.begin(call, JSON.stringify(patch));
  expect(await ui.update(call, patch)).toMatchObject({ status: "shown", revision: 2 });
  expect(readA2uiTemplate(ui.take(call, true)!.frame.content as A2uiSurface)).toEqual({ ...input, data: { ...input.data, items } });
});

test("streamed update patches leave the committed visual in place until execution", () => {
  const publish = vi.fn();
  const preview = createRichUiPreview({ runId: crypto.randomUUID(), botName: "Scout", allowed: () => true, publish });
  try {
    preview.ingest("update", "ui_update", '{"componentUpdates":[{"op":"set","component":');
    preview.ingest("update", "ui_update", '{"id":"root","component":"Text","text":"New"}}],"dataUpdates":[{"op":"append"');
    expect(publish).not.toHaveBeenCalled();
  } finally { preview.close(); }
});

test("stages the documented bound form and Button action through ui_show", async () => {
  const ui = run();
  const example = uiShowHelp.composition.examples.find(({ components }) => components.some(({ component }) => component === "Button"))!;
  const toolCallId = crypto.randomUUID();
  const anchorMessageId = crypto.randomUUID();
  const surfaceId = crypto.randomUUID();
  expect(ui.begin(toolCallId, JSON.stringify(example), UI_SHOW_ARGUMENT_MAX_BYTES, surfaceId)).toBeUndefined();
  expect(await ui.show(toolCallId, anchorMessageId, example)).toEqual({ surfaceId, revision: 1, status: "shown", note: UI_SHOWN_NOTE });
  expect(readA2uiSurfaceInput(ui.take(toolCallId, true)!.frame.content as A2uiSurface)).toEqual(example);
});

test("stages local functions and reports unknown calls at their field", async () => {
  const ui = run();
  const { example } = uiShowHelp.local;
  const anchorMessageId = crypto.randomUUID();
  const showCall = crypto.randomUUID();
  const surfaceId = crypto.randomUUID();
  ui.begin(showCall, JSON.stringify(example), UI_SHOW_ARGUMENT_MAX_BYTES, surfaceId);
  expect(await ui.show(showCall, anchorMessageId, example)).toMatchObject({ surfaceId, status: "shown" });
  expect(readA2uiSurfaceInput(ui.take(showCall, true)!.frame.content as A2uiSurface)).toEqual(example);

  const invalidCall = crypto.randomUUID();
  const invalid = { ...example, components: [{ id: "root", component: "Text", text: { call: "fetch", args: {} } }] };
  ui.begin(invalidCall, JSON.stringify(invalid));
  expect(await ui.show(invalidCall, anchorMessageId, invalid)).toMatchObject({
    code: "invalid_arguments",
    issues: [{ path: ["components", 0, "text", "call"], code: "custom", message: expect.stringContaining("help.local") }],
  });
});

test("a native snapshot can replace a composition with a template on the same anchor", async () => {
  const ui = run();
  const showCall = crypto.randomUUID();
  const anchorMessageId = crypto.randomUUID();
  const original = uiShowHelp.composition.examples[0]!;
  ui.begin(showCall, JSON.stringify(original));
  const { surfaceId } = await ui.show(showCall, anchorMessageId, original) as { surfaceId: string };
  const shown = ui.take(showCall, true)!.frame.content;
  vi.mocked(getThreadSurface).mockResolvedValue({ anchorMessageId, surface: shown, currentContext: true });
  const args = { surfaceId, expectedRevision: 1, input };
  const toolCall = crypto.randomUUID();
  ui.begin(toolCall, JSON.stringify(args));
  expect(await ui.update(toolCall, args)).toMatchObject({ code: "invalid_arguments" });
  expect(ui.take(toolCall, false)).toBeUndefined();

  const nativeCall = crypto.randomUUID();
  ui.begin(nativeCall, JSON.stringify(args));
  expect(await ui.update(nativeCall, args, true)).toEqual({ surfaceId, revision: 2, status: "shown", note: UI_SHOWN_NOTE });
  const latest = ui.take(nativeCall, true)!.frame.content as A2uiSurface;
  expect(latest).toMatchObject({ anchorMessageId, toolCallId: showCall, mutationToolCallId: nativeCall });
  expect(readA2uiSurfaceInput(latest)).toEqual(input);
});

test("composed argument errors include repair paths and share the retry budget", async () => {
  const ui = run();
  const invalid = { components: [{ id: "root", component: "Text", text: { path: "/missing" } }], data: {}, summary: "Summary." };
  for (const retriesLeft of [2, 1, 0]) {
    const id = crypto.randomUUID();
    expect(ui.begin(id, JSON.stringify(invalid))).toBeUndefined();
    expect(await ui.show(id, crypto.randomUUID(), invalid)).toMatchObject({
      code: "invalid_arguments", retriesLeft, issues: expect.arrayContaining([{ path: ["components", 0, "text"],
        code: "custom", message: "The binding must resolve to a value in the data model." }]),
    });
    expect(ui.take(id, false)).toBeUndefined();
  }
  expect(ui.begin(crypto.randomUUID(), "{}")).toMatchObject({ code: "attempt_limit" });
});

test("requires artifact access for images resolved through composed bindings", async () => {
  const artifactId = crypto.randomUUID();
  const where = vi.fn().mockResolvedValueOnce([]).mockResolvedValueOnce([{ id: artifactId, mediaType: "image/png" }]);
  const db = { select: () => ({ from: () => ({ innerJoin: () => ({ where }) }) }) } as unknown as Db;
  const ui = createUiShowRun({ db, userId, threadId, botName: "Scout" });
  const composed = {
    components: [{ id: "root", component: "Image", alt: "Storefront", artifactId: { path: "/photo" } }],
    data: { photo: artifactId }, summary: "Photo of the storefront.",
  };
  const first = crypto.randomUUID();
  ui.begin(first, JSON.stringify(composed));
  expect(await ui.show(first, crypto.randomUUID(), composed)).toMatchObject({
    code: "invalid_arguments", issues: [{ path: ["components", 0], code: "image_unavailable" }],
  });
  expect(ui.take(first, false)).toBeUndefined();
  const second = crypto.randomUUID();
  ui.begin(second, JSON.stringify(composed));
  expect(await ui.show(second, crypto.randomUUID(), composed)).toMatchObject({ surfaceId: expect.any(String), revision: 1 });
  expect(where).toHaveBeenCalledTimes(2);
  expect(readA2uiSurfaceInput(ui.take(second, true)!.frame.content as A2uiSurface)).toEqual(composed);
});

test("stages the flow recipe as a template surface", async () => {
  const ui = run();
  const flow = uiShowHelp.flow.example;
  ui.begin("flow", JSON.stringify(flow));
  expect(await ui.show("flow", crypto.randomUUID(), flow)).toMatchObject({ status: "shown" });
  expect(readA2uiTemplate(ui.take("flow", true)!.frame.content as A2uiSurface)).toEqual(flow);
});

test("checks gallery authorization and inline image type before staging", async () => {
  const gallery = uiShowHelp.gallery.example;
  const artifactId = gallery.components[0]!.data.items[0]!.artifactId;
  const where = vi.fn()
    .mockResolvedValueOnce([])
    .mockResolvedValueOnce([{ id: artifactId, mediaType: "text/html" }])
    .mockResolvedValueOnce([{ id: artifactId, mediaType: "image/png" }]);
  const db = { select: () => ({ from: () => ({ innerJoin: () => ({ where }) }) }) } as unknown as Db;
  const ui = createUiShowRun({ db, userId, threadId, botName: "Scout" });
  for (const id of ["missing", "wrong-type"]) {
    ui.begin(id, JSON.stringify(gallery));
    expect(await ui.show(id, crypto.randomUUID(), gallery)).toMatchObject({
      code: "invalid_arguments", issues: [{ path: ["components", 0, "data", "items", 0, "artifactId"], code: "image_unavailable" }],
    });
    expect(ui.take(id, false)).toBeUndefined();
  }
  ui.begin("authorized", JSON.stringify(gallery));
  expect(await ui.show("authorized", crypto.randomUUID(), gallery)).toMatchObject({ status: "shown" });
  expect(readA2uiSurfaceInput(ui.take("authorized", true)!.frame.content as A2uiSurface)).toEqual(gallery);
});

test("matches parsed wrapper arguments regardless of key order and rejects ambiguous same-name calls", () => {
  const frames: RichUiPreview[] = [];
  let time = 0;
  const preview = createRichUiPreview({ runId: crypto.randomUUID(), botName: "Scout", allowed: () => true,
    now: () => (time += 100), publish: (event) => frames.push(event) });
  const args = { id: "ownbot.ui_show", arguments: input };
  preview.ingest("first", "tool_call", JSON.stringify(args));
  const id = frames[0]!.surfaceId;
  expect(preview.claim("tool_call", "ui_show", { arguments: input, id: args.id }, true)).toBe(id);
  preview.finish(id, "retrying");
  const fixed = { ...input, summary: "Corrected count." };
  preview.ingest("second", "tool_call", JSON.stringify({ id: args.id, arguments: fixed }));
  expect(preview.claim("tool_call", "ui_show", { id: args.id, arguments: fixed }, true)).toBe(id);
  preview.finish(id, "removed");
  for (const source of ["parallel-a", "parallel-b"]) preview.ingest(source, "tool_call", JSON.stringify(args));
  expect(preview.claim("tool_call", "ui_show", args, true)).toBeUndefined();
  expect(frames.slice(-2)).toEqual([expect.objectContaining({ status: "removed" }), expect.objectContaining({ status: "removed" })]);
  preview.close();
});

test.each([{ help: true }, { id: "ownbot.ui_show", arguments: { help: true } }])("a help request takes no visual slot (%o)", (args) => {
  const frames: RichUiPreview[] = [];
  const preview = createRichUiPreview({ runId: crypto.randomUUID(), botName: "Scout", allowed: () => true,
    publish: (event) => frames.push(event) });
  const offered = "id" in args ? "tool_call" : "ui_show";
  preview.ingest("help", offered, JSON.stringify(args));
  expect(preview.claim(offered, "ui_show", args, true)).toBeUndefined();
  expect(frames.filter(({ status }) => status === "building" || status === "retrying")
    .every(({ surfaceId }) => frames.some((frame) => frame.surfaceId === surfaceId && frame.status === "removed"))).toBe(true);
  preview.close();
});

test("enforces the open-call and run surface limits", () => {
  const frames: RichUiPreview[] = [];
  let time = 0;
  const preview = createRichUiPreview({ runId: crypto.randomUUID(), botName: "Scout", allowed: () => true,
    now: () => (time += 100), publish: (event) => frames.push(event) });
  for (let index = 0; index < 6; index++) preview.ingest(String(index), "ui_show", "");
  expect(frames.filter(({ status }) => status === "building")).toHaveLength(4);
  for (let index = 0; index < 4; index++) preview.discard(String(index));
  for (let index = 6; index < 6 + A2UI_MAX_SURFACES; index++) {
    preview.ingest(String(index), "ui_show", "");
    preview.discard(String(index));
  }
  expect(frames.filter(({ status }) => status === "building")).toHaveLength(A2UI_MAX_SURFACES);
  preview.close();
});

/** A receipt's surface id and revision, the part the surface itself carries. */
function surfaceIds(receipt: object) {
  const { status, note, ...ids } = receipt as { status?: unknown; note?: unknown };
  return ids;
}

test("fixes catalog, revision and anchor on the server and stops at the visual limit", async () => {
  const ui = run();
  const anchor = crypto.randomUUID();
  for (let i = 0; i < A2UI_MAX_SURFACES; i++) {
    const id = crypto.randomUUID();
    expect(ui.begin(id, JSON.stringify(input))).toBeUndefined();
    const receipt = await ui.show(id, anchor, input);
    const frame = ui.take(id, true)?.frame;
    expect(frame).toMatchObject({
      activityType: A2UI_ACTIVITY, replace: true, content: { ...surfaceIds(receipt), anchorMessageId: anchor, botName: "Scout" },
    });
    expect(readA2uiTemplate(frame!.content as A2uiSurface)).toEqual(input);
    const { surfaceId, a2ui_operations } = frame!.content as A2uiSurface;
    expect(a2ui_operations).toEqual([
      { version: "v0.9", createSurface: { surfaceId, catalogId: A2UI_CATALOG } },
      { version: "v0.9", updateComponents: { surfaceId, components: [{ id: "root", component: "OwnBotStats", data: { path: "/data" } }] } },
      { version: "v0.9", updateDataModel: { surfaceId, path: "/", value: { data: input.data } } },
    ]);
    expect(ui.take(id, true)).toBeUndefined();
  }
  const ninth = crypto.randomUUID();
  expect(ui.begin(ninth, JSON.stringify(input))).toBeUndefined();
  expect(await ui.show(ninth, anchor, input)).toMatchObject({ code: "surface_limit", retriesLeft: 0 });
  expect(ui.take(ninth, false)).toBeUndefined();
});

test("three consecutive failures close the tool and a successful call resets the count", async () => {
  const ui = run();
  const failTransport = () => ui.begin(crypto.randomUUID(), "á".repeat(A2UI_MAX_BYTES));
  expect(failTransport()).toMatchObject({ code: "invalid_arguments", retriesLeft: 2 });

  const compare = { template: "comparison", summary: "Similar descriptions.", data: {
    title: "Long rows", columns: ["Details"], items: Array(300).fill({ label: "x", values: ["x".repeat(850)] }),
  } };
  const raw = JSON.stringify(compare);
  expect(Buffer.byteLength(raw)).toBeLessThan(UI_SHOW_ARGUMENT_MAX_BYTES);
  const expandedId = crypto.randomUUID();
  expect(ui.begin(expandedId, raw)).toBeUndefined();
  expect(await ui.show(expandedId, crypto.randomUUID(), compare)).toMatchObject({
    code: "invalid_arguments", retriesLeft: 1, issues: [{ message: "The surface exceeds 256 KiB." }],
  });
  ui.take(expandedId, false);

  const helpId = crypto.randomUUID();
  expect(ui.begin(helpId, '{"help":true}')).toBeUndefined();
  expect(await ui.show(helpId, crypto.randomUUID(), { help: true })).toMatchObject({ charts: { stackedArea: { when: expect.any(String) }, scatter: { example: expect.any(Object) } } });
  expect(ui.take(helpId, true)).toBeUndefined();

  for (const left of [2, 1, 0]) {
    const invalid = { ...input, template: "secret-value" };
    const invalidId = crypto.randomUUID();
    expect(ui.begin(invalidId, JSON.stringify(invalid))).toBeUndefined();
    const result = await ui.show(invalidId, crypto.randomUUID(), invalid);
    expect(result).toMatchObject({ code: "invalid_arguments", retriesLeft: left, issues: [{ path: ["template"] }] });
    expect(JSON.stringify(result)).not.toContain("secret-value");
    ui.take(invalidId, false);
  }
  expect(ui.begin(crypto.randomUUID(), JSON.stringify(input))).toMatchObject({ code: "attempt_limit", retriesLeft: 0 });
});

test("preserves all 5,000 points in a large chart surface", async () => {
  const ui = run();
  const id = crypto.randomUUID();
  const chart = { template: "chart", summary: "Daily totals.", data: {
    title: "Orders", kind: "line", series: ["Online"], points: Array.from({ length: 5000 }, (_, i) => ({ label: String(i), values: [i] })),
  } };
  const raw = JSON.stringify(chart);
  expect(Buffer.byteLength(raw)).toBeGreaterThan(64 * 1024);
  expect(ui.begin(id, raw)).toBeUndefined();
  expect(await ui.show(id, crypto.randomUUID(), chart)).toMatchObject({ surfaceId: expect.any(String) });
  expect(readA2uiTemplate(ui.take(id, true)!.frame.content as A2uiSurface)).toEqual(chart);
});

test("stages only an owned page reference and refuses secrets before storing the HTML", async () => {
  const store = new FakeArtifactStore();
  const ui = run(store);
  const id = crypto.randomUUID();
  const anchor = crypto.randomUUID();
  const page = { title: "Calculator", width: "full", summary: "Adds two values.", html: "界".repeat(HTML_RENDER_MAX_CHARS) };
  expect(ui.begin(id, JSON.stringify(page), HTML_RENDER_ARGUMENT_MAX_BYTES)).toBeUndefined();
  const receipt = await ui.renderHtml(id, anchor, page);
  const staged = ui.take(id, true)!;
  expect(staged.frame.content).toMatchObject({ ...surfaceIds(receipt), htmlPage: { title: page.title, width: "full" }, anchorMessageId: anchor, summary: page.summary });
  expect(staged.frame.content).not.toHaveProperty("html");
  expect(staged.artifact).toMatchObject({ mediaType: "text/html", sizeBytes: 3 * HTML_RENDER_MAX_CHARS });
  const { userId, storageKey } = staged.artifact!;
  expect(await new Response((await store.get({ userId, storageKey }))!.stream).text()).toBe(page.html);
  await ui.discard(staged.artifact!, false);
  expect(await store.get({ userId, storageKey })).toBeNull();

  const login = { ...page, html: [
    '<input type="password" id="password" placeholder="Mật khẩu">',
    "<script>const password = document.getElementById('password').value;",
    "errors.password = 'Mật khẩu phải có ít nhất 6 ký tự'; const token = '';</script>",
  ].join("\n") };
  const loginId = `${id}-login`;
  expect(ui.begin(loginId, JSON.stringify(login), HTML_RENDER_ARGUMENT_MAX_BYTES)).toBeUndefined();
  expect(await ui.renderHtml(loginId, anchor, login)).not.toHaveProperty("code");
  await ui.discard(ui.take(loginId, true)!.artifact!, false);

  const secret = { ...page, html: '<div data-access-token="credential-value">Hi</div>' };
  expect(ui.begin(id, JSON.stringify(secret), HTML_RENDER_ARGUMENT_MAX_BYTES)).toBeUndefined();
  expect(await ui.renderHtml(id, anchor, secret)).toMatchObject({ code: "invalid_arguments" });
  expect(ui.take(id, false)).toBeUndefined();
});

test("replaces an owned page with a new artifact under the original anchor and revision guard", async () => {
  const store = new FakeArtifactStore();
  const ui = run(store);
  const page = { title: "Calculator", summary: "Adds two values.", html: "<p>Original</p>" };
  const original = "original-page-call";
  const anchorMessageId = crypto.randomUUID();
  ui.begin(original, JSON.stringify(page));
  await ui.renderHtml(original, anchorMessageId, page);
  const first = ui.take(original, true)!;
  const artifact = first.artifact!;
  const surfaceId = artifact.id!;
  const row = { id: surfaceId, userId, botId: artifact.botId, channelId: null, name: artifact.name,
    familyId: surfaceId, version: 1, mediaType: artifact.mediaType, sizeBytes: artifact.sizeBytes,
    sha256: artifact.sha256, storageKey: artifact.storageKey, operationKey: artifact.operationKey,
    sourceThreadId: threadId, sourceRunId: artifact.source!.runId, sourceToolCallId: original, createdAt: new Date(0), pendingChatUpload: false };
  const replacement = { ...page, html: "<p>Updated</p>", replace: { surfaceId, expectedRevision: 1 } };
  const attempt = async (call: string) => {
    ui.begin(call, JSON.stringify(replacement));
    return ui.renderHtml(call, "later-message", replacement);
  };
  vi.mocked(getThreadSurface).mockResolvedValue({ anchorMessageId, currentContext: false, surface: first.frame.content });
  expect(await attempt("outside-context")).toMatchObject({ code: "not_found" });
  expect(ui.take("outside-context", false)).toBeUndefined();
  vi.mocked(getThreadSurface).mockResolvedValue({ anchorMessageId, currentContext: true, surface: first.frame.content });
  vi.mocked(getArtifact).mockResolvedValue({ ...row, botId: crypto.randomUUID() });
  expect(await attempt("different-bot")).toMatchObject({ code: "not_found" });
  expect(ui.take("different-bot", false)).toBeUndefined();
  vi.mocked(getArtifact).mockResolvedValue(row);
  expect(await attempt("replacement")).toMatchObject({ surfaceId, revision: 2 });
  expect(getThreadSurface).toHaveBeenLastCalledWith(expect.anything(), { userId, threadId, surfaceId });
  expect(getArtifact).toHaveBeenLastCalledWith(expect.anything(), userId, surfaceId);
  const next = ui.take("replacement", true)!;
  expect(next.frame.content).toMatchObject({ surfaceId, revision: 2, anchorMessageId, toolCallId: original,
    mutationToolCallId: "replacement", htmlPage: { title: page.title, artifactId: next.artifact!.id } });
  expect(next.artifact).toMatchObject({ name: artifact.name, source: { threadId, toolCallId: "replacement" } });
  expect(next.artifact!.id).not.toBe(surfaceId);
  expect(await new Response((await store.get({ userId, storageKey: next.artifact!.storageKey }))!.stream).text()).toBe(replacement.html);
  vi.mocked(getThreadSurface).mockResolvedValue({ anchorMessageId, currentContext: true, surface: next.frame.content });
  expect(await attempt("stale")).toMatchObject({ code: "revision_conflict" });
  expect(ui.take("stale", false)).toBeUndefined();
  await ui.discard(next.artifact!, false);
  expect(await store.get({ userId, storageKey: artifact.storageKey })).not.toBeNull();
});

test("resolves bound media on show and update while keeping the source binding available", async () => {
  const first = "https://media.example/first.png";
  const second = "https://media.example/second.png";
  const artifactId = crypto.randomUUID();
  const resolveMedia = vi.fn<NonNullable<Parameters<typeof createUiShowRun>[0]["resolveMedia"]>>()
    .mockResolvedValueOnce({ kind: "image", url: first, artifactId })
    .mockResolvedValueOnce(undefined);
  const ui = createUiShowRun({ db: {} as Db, userId, threadId, botName: "Scout", resolveMedia });
  const composed = {
    components: [{ id: "root", component: "Image", alt: "Trail view", url: { path: "/photo" } }],
    data: { photo: first }, summary: "A photo from the trail.",
  };
  const anchorMessageId = crypto.randomUUID();
  ui.begin("show", JSON.stringify(composed));
  expect(await ui.show("show", anchorMessageId, composed)).toMatchObject({ status: "shown" });
  const surface = ui.take("show", true)!.frame.content as A2uiSurface;
  expect(surface.resolvedMedia).toEqual([{ kind: "image", url: first, artifactId }]);
  expect(readA2uiSurfaceInput(surface)).toEqual(composed);

  vi.mocked(getThreadSurface).mockResolvedValueOnce({ anchorMessageId, surface, currentContext: true });
  const update = { surfaceId: surface.surfaceId, expectedRevision: 1, dataUpdates: [{ path: "/photo", value: second }] };
  ui.begin("update", JSON.stringify(update));
  expect(await ui.update("update", update)).toMatchObject({ status: "shown", revision: 2 });
  const revised = ui.take("update", true)!.frame.content as A2uiSurface;
  expect(revised.resolvedMedia).toBeUndefined();
  expect(readA2uiSurfaceInput(revised)).toEqual({ ...composed, data: { photo: second } });
  expect(resolveMedia.mock.calls).toEqual([[first, "image", "show"], [second, "image", "update"]]);
});

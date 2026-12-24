import { expect, test } from "vitest";
import { a2uiLocalAction, a2uiValueCall, applyA2uiLocalAction, evaluateA2uiValue } from "./a2ui-functions.ts";
import {
  A2UI_MAX_FUNCTIONS, UiShowCompositionInputSchema, UiUpdateInputSchema, buildA2uiCompositionPreview,
  resolveA2uiAction, resolveA2uiLocalComposition,
} from "./a2ui.ts";

const data = { amount: "8", flag: true, values: [2, 4], rows: [{ price: 3 }, { price: 7 }], "a/b": { "~c": false } };
const pair = { a: { path: "/amount" }, b: 2 };

test.each([
  ["add", pair, 10], ["subtract", pair, 6], ["multiply", pair, 16], ["divide", pair, 4],
  ["min", pair, 2], ["max", pair, 8], ["greaterThan", pair, true], ["lessThan", pair, false],
  ["round", { value: 3.14159, digits: 2 }, 3.14],
  ["formatNumber", { value: 1234.5, digits: 2 }, "1,234.50"],
  ["formatCurrency", { value: 8, currency: "USD" }, "$8.00"],
  ["concat", { values: ["Tip: ", { call: "add", args: pair }, "!"] }, "Tip: 10!"],
  ["concat", { values: { path: "/values" } }, "24"],
  ["if", { condition: { path: "/flag" }, then: "on", else: { path: "/missing" } }, "on"],
  ["equals", { a: { path: "/amount" }, b: "8" }, true],
  ["equals", { a: { path: "/amount" }, b: 8 }, false],
  ["and", { a: { path: "/flag" }, b: false }, false],
  ["or", { a: { path: "/a~1b/~0c" }, b: { path: "/flag" } }, true],
  ["not", { value: { path: "/flag" } }, false],
  ["length", { path: "/values" }, 2],
  ["sum", { path: "/values" }, 6],
  ["sum", { path: "/rows", field: "price" }, 10],
  ["divide", { a: 4, b: 0 }, undefined],
  ["add", { a: { path: "/missing" }, b: 2 }, undefined],
  ["sum", { path: "/rows", field: "missing" }, undefined],
  ["length", { path: "/missing" }, undefined],
] as const)("%s evaluates %o to %o", (call, args, expected) => {
  expect(evaluateA2uiValue(a2uiValueCall.parse({ call, args }), data, "en-US")).toBe(expected);
});

test("formats in the viewer locale and reads relative item bindings", () => {
  const format = a2uiValueCall.parse({ call: "formatNumber", args: { value: { path: "price" }, digits: 1 } });
  expect(evaluateA2uiValue(format, data, "de-DE", { price: 1234.5 }, true)).toBe("1.234,5");
});

test("applies each local action without mutating the source model", () => {
  const act = (model: Record<string, unknown>, call: string, args: unknown) =>
    applyA2uiLocalAction(a2uiLocalAction.parse({ call, args }), model);
  const original = { list: [1, 2], flag: true, count: 2 };
  const set = act(original, "setValue", { path: "/name", value: { call: "concat", args: { values: ["Item ", { path: "/count" }] } } });
  expect(set.name).toBe("Item 2");
  const toggled = act(set, "toggle", { path: "/flag" });
  expect(toggled.flag).toBe(false);
  const incremented = act(toggled, "increment", { path: "/count", by: 3, min: 0, max: 4 });
  expect(incremented.count).toBe(4);
  const appended = act(incremented, "appendValue", { path: "/list", value: { path: "/count" } });
  expect(appended.list).toEqual([1, 2, 4]);
  expect(act(appended, "removeIndex", { path: "/list", index: 1 }).list).toEqual([1, 4]);
  expect(act(appended, "removeIndex", { path: "/list", index: 4 })).toBe(appended);
  expect(act(appended, "appendValue", { path: "/missing", value: 4 })).toBe(appended);
  expect(act(appended, "setValue", { path: "/list/05", value: 4 })).toBe(appended);
  expect(act(appended, "setValue", { path: "/name", value: { path: "/missing" } })).toBe(appended);
  expect(original).toEqual({ list: [1, 2], flag: true, count: 2 });
});

const toggle = { call: "toggle", args: { path: "/flag" }, returnType: "void" };
const display = { call: "if", args: { condition: { path: "/flag" }, then: "On", else: "Off" }, returnType: "string" };
const composition = {
  components: [
    { id: "root", component: "Column", children: ["badge", "alert", "progress", "toggle"] },
    { id: "badge", component: "Badge", label: display },
    { id: "alert", component: "Alert", tone: "info", text: display },
    { id: "progress", component: "Progress", label: "Score", value: { call: "add", args: pair } },
    { id: "toggle", component: "Button", child: "label", action: { functionCall: toggle } },
    { id: "label", component: "Text", text: "Toggle" },
  ],
  data,
  summary: "A local toggle.",
};

test("validates local display and action shapes on committed surfaces, previews and patches", () => {
  const input = UiShowCompositionInputSchema.parse(composition);
  expect(buildA2uiCompositionPreview(composition.components, data, composition.summary)?.components)
    .toEqual(expect.arrayContaining([expect.objectContaining({ component: "Badge", label: "On" })]));
  expect(UiUpdateInputSchema.safeParse({ surfaceId: crypto.randomUUID(), expectedRevision: 1,
    componentUpdates: [{ op: "set", component: composition.components[1] }] }).success).toBe(true);
  expect(resolveA2uiAction(input, { componentId: "toggle", actionId: "toggle", values: {} })).toEqual({ error: "unknown_action" });
  const updated = applyA2uiLocalAction(a2uiLocalAction.parse(toggle), data);
  expect(resolveA2uiLocalComposition(input, updated)?.children[0]?.component).toMatchObject({ label: "Off" });
});

test.each([
  { call: "fetch", args: { url: "https://example.test" } },
  { call: "increment", args: { path: "/flag", by: 1, step: 2 } },
  { call: "toggle", args: {} },
  { call: "toggle", args: { path: "flag" } },
  { call: "toggle", args: { path: "/__proto__/flag" } },
  { call: "toggle", args: { path: "/constructor/prototype/flag" } },
  { call: "toggle", args: { path: "/bad~2escape" } },
  { call: "toggle", args: { path: "/flag" }, returnType: "undefined" },
  { call: "setValue", args: { path: "/flag", value: { path: "/prototype/flag" } } },
  { call: "setValue", args: { path: "/flag", value: { call: "navigate", args: {} } } },
])("rejects malformed or unsupported local actions (%o)", (functionCall) => {
  const components = composition.components.map((node) => node.id === "toggle" ? { ...node, action: { functionCall } } : node);
  expect(UiShowCompositionInputSchema.safeParse({ ...composition, components }).success).toBe(false);
});

test("reports an unknown display function at its call field", () => {
  const result = UiShowCompositionInputSchema.safeParse({ ...composition,
    components: [{ id: "root", component: "Text", text: { call: "unknown", args: {} } }] });
  expect(result.error?.issues).toEqual([expect.objectContaining({ path: ["components", 0, "text", "call"] })]);
});

test("bounds function depth and counts nested calls across components", () => {
  const nested = (levels: number): unknown => levels === 1 ? { call: "not", args: { value: true } }
    : { call: "not", args: { value: nested(levels - 1) } };
  expect(a2uiValueCall.safeParse(nested(6)).success).toBe(true);
  expect(a2uiValueCall.safeParse(nested(7)).success).toBe(false);
  expect(a2uiLocalAction.safeParse({ call: "setValue", args: { path: "/flag", value: nested(6) } }).success).toBe(false);
  const components = (count: number) => {
    const nodes = Array.from({ length: count }, (_, index) => ({ id: `label-${index}`, component: "Text", text: nested(2) }));
    return [{ id: "root", component: "Column", children: nodes.map(({ id }) => id) }, ...nodes];
  };
  expect(UiShowCompositionInputSchema.safeParse({ ...composition, components: components(A2UI_MAX_FUNCTIONS / 2) }).success).toBe(true);
  const tooMany = components(A2UI_MAX_FUNCTIONS / 2 + 1);
  expect(UiShowCompositionInputSchema.safeParse({ ...composition, components: tooMany }).error?.issues)
    .toEqual([expect.objectContaining({ path: ["components"], message: "Use at most 200 function calls per surface." })]);
  expect(buildA2uiCompositionPreview(tooMany, data, composition.summary)).toBeNull();
});

test("limits local collection changes to display-only subtrees and preserves committed link targets", () => {
  const input = UiShowCompositionInputSchema.parse({
    components: [
      { id: "root", component: "Column", children: ["link", "list"] },
      { id: "link", component: "Link", label: display, url: { path: "/url" } },
      { id: "list", component: "List", children: { componentId: "image", path: "/photos" } },
      { id: "image", component: "Image", alt: "Example", url: { path: "" } },
    ],
    data: { flag: true, url: "https://example.test/original", photos: ["https://example.test/photo"] },
    summary: "A link and a photo.",
  });
  const rendered = resolveA2uiLocalComposition(input, {
    flag: false, url: "https://example.test/other", photos: ["https://example.test/other-photo"],
  });
  expect(rendered?.children[0]?.component).toMatchObject({ label: "Off", url: "https://example.test/original" });
  expect(rendered?.children[1]?.children[0]?.component).toMatchObject({ url: "https://example.test/photo" });
});

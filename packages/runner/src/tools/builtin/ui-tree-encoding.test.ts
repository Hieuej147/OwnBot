import { expect, test } from "vitest";
import { encodeUiTree } from "./ui-tree-encoding.ts";

const id = (letter: string) => letter.repeat(32);
const bounds = { x: 0, y: 0, width: 10, height: 10 };
const node = (letter: string, depth: number, parent: string | undefined, fields: Partial<{
  role: string; name: string; value: string; description: string; states: string[]; actions: string[]; bounds: typeof bounds | null;
}> = {}) => ({
  element: id(letter), ...(parent && { parent: id(parent) }), depth, role: "panel", name: "",
  states: ["enabled", "visible", "showing"], actions: [], bounds, ...fields,
});

const form = [
  node("a", 0, undefined, { role: "frame", name: "Sample form" }),
  node("b", 1, "a"),
  node("c", 2, "b"),
  node("d", 3, "c", { role: "label", name: "Full name", description: "Full name" }),
  node("e", 3, "c", { role: "entry", value: "Tran Thi B", states: ["enabled", "editable", "focused", "showing"] }),
  node("f", 3, "c", { role: "push button", actions: ["doDefault"] }),
  node("g", 3, "c", { role: "filler", name: "\uFFFC " }),
  node("h", 3, "c", { role: "list item", bounds: null }),
];

test("structural containers are left out and the kept controls move up to their nearest kept ancestor", () => {
  const kept = (encodeUiTree(form, "full") as { element: string; parent?: string }[]).map(({ element, parent }) => [element[0], parent?.[0]]);
  // b is kept at depth 1; c is an unnamed panel; g holds only a child placeholder; h is an item with no bounds.
  expect(kept).toEqual([["a", undefined], ["b", "a"], ["d", "b"], ["e", "b"], ["f", "b"]]);
});

test("compact leaves out empty fields and counts kept children", () => {
  expect(encodeUiTree(form, "compact").slice(0, 4)).toEqual([
    { element: id("a"), depth: 0, role: "frame", name: "Sample form", childCount: 1, bounds, states: ["enabled", "visible", "showing"] },
    { element: id("b"), parent: id("a"), depth: 1, role: "panel", childCount: 3, bounds, states: ["enabled", "visible", "showing"] },
    { element: id("d"), parent: id("b"), depth: 3, role: "label", name: "Full name", description: "Full name", bounds,
      states: ["enabled", "visible", "showing"] },
    { element: id("e"), parent: id("b"), depth: 3, role: "entry", bounds, states: ["enabled", "editable", "focused", "showing"], value: "Tran Thi B" },
  ]);
});

test("minimal keeps what tells controls apart", () => {
  expect(encodeUiTree(form, "minimal")).toEqual([
    { element: id("a"), role: "frame", name: "Sample form" },
    { element: id("b"), role: "panel" },
    { element: id("d"), role: "label", name: "Full name" },
    { element: id("e"), role: "entry", value: "Tran Thi B", states: ["editable", "focused"] },
    { element: id("f"), role: "push button" },
  ]);
});

test("a control whose parent was read on an earlier page keeps that parent", () => {
  expect(encodeUiTree([node("k", 4, "z", { role: "check box", name: "Remember me", states: ["checked"] })], "compact"))
    .toMatchObject([{ element: id("k"), parent: id("z") }]);
});

test("a live region is kept for the text in its children", () => {
  const roles = (nodes: ReturnType<typeof node>[]) => encodeUiTree(nodes, "minimal").map(({ role }) => role);
  expect(roles([node("m", 2, "y", { role: "status bar" }), node("n", 3, "m", { role: "label", name: "Saved" })])).toEqual(["status bar", "label"]);
  expect(roles([node("m", 2, "y", { role: "status bar" })])).toEqual([]);
});

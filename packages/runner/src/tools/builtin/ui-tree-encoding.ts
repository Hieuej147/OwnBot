import type { UserComputerUiNodesSchema } from "@ownbot/contracts";
import type { z } from "zod";

// The keep rule, role lists, routine states and the three encodings follow computer-use-linux (MIT, Avi Fenesh):
// should_keep_accessibility_node and compact_accessibility_tree in src/server.rs, and NodeDetail in src/tree_encoding.rs.
const ROUTINE_STATES = new Set([
  "enabled", "sensitive", "showing", "visible", "focusable", "selectable", "selectable-text",
  "single-line", "multi-line", "supports-autocompletion", "opaque", "horizontal", "vertical",
]);
const CONTROL_ROLES = new Set([
  "push button", "button", "toggle button", "check box", "radio button", "link", "entry", "password text",
  "combo box", "menu item", "check menu item", "radio menu item", "page tab", "slider", "spin button", "switch",
]);
const LIVE_REGION_ROLES = new Set(["alert", "status bar", "statusbar", "notification", "log", "marquee", "timer", "info bar"]);
const PAGE_ROLES = new Set(["document web", "DocumentWeb"]);
const ITEM_ROLES = new Set(["page tab", "menu item", "menu", "list item", "tree item"]);
// Chromium lists these on every element, whether or not they do anything.
const GENERIC_ACTIONS = new Set(["doDefault", "showContextMenu", "clickAncestor", "click-ancestor"]);

export type UiTreeDetail = "minimal" | "compact" | "full";
type UiNode = z.infer<typeof UserComputerUiNodesSchema>[number];

// Not empty, blank, or only the U+FFFC placeholders a container keeps for its children.
const readable = (text: string | undefined): text is string => text !== undefined && text.replace(/[\s\uFFFC]/gu, "") !== "";

/**
 * Leaves out structural containers and encodes the rest. A kept node's parent is its nearest kept ancestor.
 * A page holds part of a breadth-first tree, so a parent on an earlier page keeps its original ID.
 */
export function encodeUiTree(nodes: UiNode[], detail: UiTreeDetail) {
  const byElement = new Map(nodes.map((node) => [node.element, node]));
  const children = new Map<string, number>();
  for (const node of nodes) if (node.parent !== undefined) children.set(node.parent, (children.get(node.parent) ?? 0) + 1);
  const kept = (node: UiNode) => node.depth <= 1 ||
    node.actions.some((action) => !GENERIC_ACTIONS.has(action)) || node.states.includes("editable") || node.value !== undefined ||
    readable(node.name) || readable(node.description) || CONTROL_ROLES.has(node.role) ||
    (LIVE_REGION_ROLES.has(node.role) && (children.get(node.element) ?? 0) > 0) || PAGE_ROLES.has(node.role) ||
    (ITEM_ROLES.has(node.role) && node.bounds !== null);
  const keptParent = (node: UiNode) => {
    let parent = node.parent;
    while (parent !== undefined) {
      const next = byElement.get(parent);
      if (!next || kept(next)) return parent;
      parent = next.parent;
    }
    return undefined;
  };
  const list = nodes.filter(kept).map((node) => ({ ...node, parent: keptParent(node) }));
  if (detail === "full") return list;
  if (detail === "minimal") {
    return list.map(({ element, role, name, value, states }) => {
      const distinct = states.filter((state) => !ROUTINE_STATES.has(state));
      return {
        element, role,
        ...(readable(name) && { name }),
        ...(value !== undefined && value !== name && { value }),
        ...(distinct.length > 0 && { states: distinct }),
      };
    });
  }
  const keptChildren = new Map<string, number>();
  for (const { parent } of list) if (parent !== undefined) keptChildren.set(parent, (keptChildren.get(parent) ?? 0) + 1);
  return list.map(({ element, parent, depth, role, name, description, states, actions, value, bounds }) => ({
    element, ...(parent !== undefined && { parent }), depth, role,
    ...(readable(name) && { name }),
    ...(readable(description) && { description }),
    ...(keptChildren.has(element) && { childCount: keptChildren.get(element) }),
    ...(bounds !== null && { bounds }),
    ...(states.length > 0 && { states }),
    ...(actions.length > 0 && { actions }),
    ...(value !== undefined && { value }),
  }));
}

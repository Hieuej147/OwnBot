import type { A2uiFlow } from "@ownbot/contracts";

const nodeWidth = 168;
const nodeHeight = 80;
const gap = 52;
const inset = 24;
type Point = { x: number; y: number };

/** Place a node after its predecessors; break feedback loops in input order. */
export function layoutFlow({ nodes, edges, direction }: A2uiFlow) {
  const horizontal = direction === "left-to-right";
  const remaining = new Set(nodes.map(({ id }) => id));
  const ranks = new Map<string, number>();
  const layers: A2uiFlow["nodes"][] = [];
  while (remaining.size) {
    const id = [...remaining].find((id) => !edges.some((edge) => edge.to === id && edge.from !== id && remaining.has(edge.from)))
      ?? remaining.values().next().value!;
    const rank = edges.reduce((rank, edge) => edge.to === id && ranks.has(edge.from)
      ? Math.max(rank, ranks.get(edge.from)! + 1) : rank, 0);
    remaining.delete(id);
    ranks.set(id, rank);
  }
  for (const node of nodes) (layers[ranks.get(node.id)!] ??= []).push(node);
  const breadth = Math.max(1, ...layers.map((layer) => layer.length));
  const across = horizontal ? nodeHeight + gap : nodeWidth + gap;
  const along = horizontal ? nodeWidth + gap : nodeHeight + gap;
  const placed = layers.flatMap((layer, rank) => layer.map((node, index) => {
    const offset = (index + (breadth - layer.length) / 2) * across + inset;
    const depth = rank * along + inset;
    return { ...node, x: horizontal ? depth : offset, y: horizontal ? offset : depth };
  }));
  const byId = new Map(placed.map((node) => [node.id, node]));
  const routed = edges.map((edge) => {
    const from = byId.get(edge.from)!;
    const to = byId.get(edge.to)!;
    const forward = ranks.get(to.id)! > ranks.get(from.id)!;
    let start: Point, end: Point, control1: Point, control2: Point;
    if (!forward) {
      // Enter and leave on the side so return edges and self-loops have an arrow.
      start = { x: from.x + nodeWidth, y: from.y + nodeHeight / 3 };
      end = { x: to.x + nodeWidth, y: to.y + nodeHeight * 2 / 3 };
      const side = Math.max(start.x, end.x) + inset;
      control1 = { x: side, y: start.y };
      control2 = { x: side, y: end.y };
    } else if (horizontal) {
      start = { x: from.x + nodeWidth, y: from.y + nodeHeight / 2 };
      end = { x: to.x, y: to.y + nodeHeight / 2 };
      const mid = (start.x + end.x) / 2;
      control1 = { x: mid, y: start.y };
      control2 = { x: mid, y: end.y };
    } else {
      start = { x: from.x + nodeWidth / 2, y: from.y + nodeHeight };
      end = { x: to.x + nodeWidth / 2, y: to.y };
      const mid = (start.y + end.y) / 2;
      control1 = { x: start.x, y: mid };
      control2 = { x: end.x, y: mid };
    }
    const dx = Math.sign(end.x - control2.x);
    const dy = Math.sign(end.y - control2.y);
    const { x, y } = end;
    const arrow = `M ${x - 8 * dx + 4 * dy} ${y - 8 * dy - 4 * dx} L ${x} ${y} L ${x - 8 * dx - 4 * dy} ${y - 8 * dy + 4 * dx}`;
    const path = `M ${start.x} ${start.y} C ${control1.x} ${control1.y}, ${control2.x} ${control2.y}, ${x} ${y} ${arrow}`;
    return { path, label: edge.label, x: (start.x + 3 * control1.x + 3 * control2.x + x) / 8,
      y: (start.y + 3 * control1.y + 3 * control2.y + y) / 8, from: from.label, to: to.label };
  });
  return {
    nodes: placed, edges: routed, nodeWidth, nodeHeight,
    width: (horizontal ? layers.length * along : breadth * across) - gap + inset * 2,
    height: (horizontal ? breadth * across : layers.length * along) - gap + inset * 2,
  };
}

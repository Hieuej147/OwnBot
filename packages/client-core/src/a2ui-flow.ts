import type { A2uiFlow } from "@ownbot/contracts";

const nodeWidth = 168;
const nodeHeight = 80;
const inset = 24;
const arrowLength = 8;
const lineHeight = 14;
const labelLineLength = 12;
type Point = { x: number; y: number };
type Label = { text: string; width: number; height: number };

function pill(lines: string[]): Label {
  // Allow one em per character so the same box works with both platforms' fonts.
  return { text: lines.join("\n"), width: Math.max(...lines.map((line) => Array.from(line).length)) * 12 + 12,
    height: lines.length * lineHeight + 6 };
}

function shortLabel(characters: string[]) {
  if (characters.length <= labelLineLength) return pill([characters.join("")]);
  const middle = Math.ceil(characters.length / 2);
  const spaces = characters.flatMap((character, index) => character === " " && index <= labelLineLength
    && characters.length - index - 1 <= labelLineLength ? [index] : []);
  const split = spaces.sort((a, b) => Math.abs(a - middle) - Math.abs(b - middle))[0] ?? middle;
  return pill([characters.slice(0, split).join(""), characters.slice(split).join("").trimStart()]);
}

/** Place a node after its predecessors; break feedback loops in input order. */
export function layoutFlow({ nodes, edges, direction }: A2uiFlow, availableWidth?: number) {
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

  const connections = new Set(edges.map(({ from, to }) => `${from}:${to}`));
  let nextNumber = 1;
  const labels = edges.map(({ label }) => {
    if (!label) return {};
    const characters = Array.from(label.trim().replace(/\s+/gu, " "));
    if (characters.length <= 2 * labelLineLength) return { label: shortLabel(characters) };
    const legendNumber = nextNumber++;
    return { label: pill([String(legendNumber)]), legendNumber };
  });

  function place(horizontal: boolean) {
    const breadth = Math.max(...layers.map((layer) => layer.length));
    const maxLabelWidth = Math.max(0, ...labels.map(({ label }) => label?.width ?? 0));
    const maxLabelHeight = Math.max(0, ...labels.map(({ label }) => label?.height ?? 0));
    const maxAlong = horizontal ? maxLabelWidth : maxLabelHeight;
    const maxAcross = horizontal ? maxLabelHeight : maxLabelWidth;
    const gap = Math.max(52, maxAlong + 2 * (arrowLength + 4));
    const nodeAlong = horizontal ? nodeWidth : nodeHeight;
    const nodeAcross = horizontal ? nodeHeight : nodeWidth;
    const along = nodeAlong + gap;
    const across = nodeAcross + 52;
    const gridAlong = layers.length * along - gap;
    const gridAcross = breadth * across - 52;
    const point = (depth: number, offset: number): Point => horizontal ? { x: depth, y: offset } : { x: offset, y: depth };
    const depthOf = ({ x, y }: Point) => horizontal ? x : y;
    const crossOf = ({ x, y }: Point) => horizontal ? y : x;
    const placed = layers.flatMap((layer, rank) => layer.map((node, index) => ({
      ...node, ...point(rank * along, (index + (breadth - layer.length) / 2) * across),
    })));
    const byId = new Map(placed.map((node) => [node.id, node]));
    const outerLanes = new Map<string, number>();
    const routes = edges.map((edge, index) => {
      const from = byId.get(edge.from)!;
      const to = byId.get(edge.to)!;
      const ranksApart = ranks.get(to.id)! - ranks.get(from.id)!;
      const forward = ranksApart > 0;
      const paired = from !== to && connections.has(`${edge.to}:${edge.from}`);
      const { label, legendNumber } = labels[index]!;
      let start: Point, end: Point, control1: Point, control2: Point, center: Point;
      let bends: [Point, Point] | undefined;
      if (forward || paired) {
        const spanningPair = paired && Math.abs(ranksApart) > 1;
        const labelAcross = (horizontal ? label?.height : label?.width) ?? 0;
        const lane = paired ? Math.max(12, labelAcross / 2 + 4) : 0;
        const port = Math.min(nodeAcross / 2 - arrowLength, lane);
        const side = forward ? -1 : 1;
        const startDepth = depthOf(from) + (forward ? nodeAlong : 0);
        const endDepth = depthOf(to) + (forward ? 0 : nodeAlong);
        const startCross = crossOf(from) + nodeAcross / 2 + side * port;
        const endCross = crossOf(to) + nodeAcross / 2 + side * port;
        start = point(startDepth, startCross);
        end = point(endDepth, endCross);
        const mid = (startDepth + endDepth) / 2;
        if (spanningPair) {
          // Put pairs that skip ranks outside the grid so intervening nodes stay clear.
          const pair = forward ? `${edge.from}:${edge.to}` : `${edge.to}:${edge.from}`;
          if (!outerLanes.has(pair)) outerLanes.set(pair, outerLanes.size * 2);
          const track = outerLanes.get(pair)! + (forward ? 0 : 1);
          const outer = gridAcross + inset + maxAcross + track * (maxAcross + 12);
          const step = forward ? 2 * (arrowLength + 4) : -(arrowLength + 4);
          control1 = point(startDepth + step, startCross);
          control2 = point(endDepth - step, endCross);
          bends = [point(startDepth + step, outer), point(endDepth - step, outer)];
          center = point(mid, outer);
        } else {
          control1 = point(mid, startCross);
          control2 = point(mid, endCross);
          center = point(mid, (startCross + endCross) / 2 + side * (lane - port));
        }
      } else {
        // Leave space to the right for self-loops and other feedback edges.
        start = { x: from.x + nodeWidth, y: from.y + nodeHeight / 3 };
        end = { x: to.x + nodeWidth, y: to.y + nodeHeight * 2 / 3 };
        const edgeX = Math.max(start.x, end.x);
        const centerX = edgeX + Math.max(inset, (label?.width ?? 0) / 2 + arrowLength + 4);
        const side = (8 * centerX - start.x - end.x) / 6;
        control1 = { x: side, y: start.y };
        control2 = { x: side, y: end.y };
        center = { x: centerX, y: (start.y + end.y) / 2 };
      }
      const box = label && { ...label, x: center.x - label.width / 2, y: center.y - label.height / 2 };
      return { start, end, control1, control2, bends, box, legendNumber, label: edge.label, from: from.label, to: to.label };
    });

    const grid = point(gridAlong, gridAcross);
    let minX = 0, minY = 0, maxX = grid.x, maxY = grid.y;
    for (const { control1, control2, bends, box } of routes) {
      for (const { x, y } of [control1, control2, ...(bends ?? [])]) {
        maxX = Math.max(maxX, x);
        maxY = Math.max(maxY, y);
      }
      if (box) {
        minX = Math.min(minX, box.x);
        minY = Math.min(minY, box.y);
        maxX = Math.max(maxX, box.x + box.width);
        maxY = Math.max(maxY, box.y + box.height);
      }
    }
    const left = inset - minX;
    const top = inset - minY;
    const translate = ({ x, y }: Point) => `${x + left} ${y + top}`;
    return {
      direction: horizontal ? "left-to-right" as const : "top-down" as const,
      nodes: placed.map((node) => ({ ...node, x: node.x + left, y: node.y + top })),
      edges: routes.map(({ start, end, control1, control2, bends, box, ...edge }) => {
        const { x, y } = end;
        const dx = Math.sign(x - control2.x);
        const dy = Math.sign(y - control2.y);
        const before = translate({ x: x - arrowLength * dx + 4 * dy, y: y - arrowLength * dy - 4 * dx });
        const after = translate({ x: x - arrowLength * dx - 4 * dy, y: y - arrowLength * dy + 4 * dx });
        const tip = translate(end);
        const path = bends
          ? `M ${[start, control1, ...bends, control2, end].map(translate).join(" L ")}`
          : `M ${translate(start)} C ${translate(control1)}, ${translate(control2)}, ${tip}`;
        return { ...edge, path: `${path} M ${before} L ${tip} L ${after}`,
          pill: box && { ...box, x: box.x + left, y: box.y + top } };
      }),
      nodeWidth, nodeHeight, width: Math.ceil(maxX + left + inset), height: Math.ceil(maxY + top + inset),
    };
  }

  if (direction !== "top-down" && availableWidth !== undefined) {
    const horizontal = place(true);
    if (horizontal.width <= availableWidth) return horizontal;
  }
  return place(false);
}

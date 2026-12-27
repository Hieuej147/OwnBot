import { partialA2uiFlow, type A2uiFlow } from "@ownbot/contracts";
import { expect, test } from "vitest";
import { layoutFlow } from "./a2ui-flow.ts";

const request: A2uiFlow = {
  title: "Request path",
  direction: "left-to-right",
  nodes: [
    { id: "browser", label: "Browser" },
    { id: "lb", label: "Load balancer" },
    { id: "app", label: "App server" },
    { id: "db", label: "Database" },
  ],
  edges: [
    { from: "browser", to: "lb", label: "HTTPS" },
    { from: "lb", to: "app", label: "Request" },
    { from: "app", to: "db", label: "Truy vấn dữ liệu" },
    { from: "lb", to: "browser", label: "Response" },
    { from: "db", to: "app", label: "Kết quả" },
    { from: "app", to: "lb", label: "Payload" },
  ],
};

test("uses the diagram's full width to decide when to switch direction", () => {
  const horizontal = layoutFlow(request, 1600);
  expect(horizontal.direction).toBe("left-to-right");
  expect(layoutFlow(request, horizontal.width).direction).toBe("left-to-right");
  expect(layoutFlow(request, horizontal.width - 1).direction).toBe("top-down");
  const narrow = layoutFlow(request, 300);
  expect(narrow.direction).toBe("top-down");
  expect(narrow.width).toBeLessThanOrEqual(300);
  expect(narrow.nodes.map(({ y }) => y)).toEqual([...narrow.nodes.map(({ y }) => y)].sort((a, b) => a - b));
  expect(new Set(narrow.nodes.map(({ y }) => y)).size).toBe(4);
  expect(layoutFlow(request, narrow.width - 1).width).toBe(narrow.width);
  expect(layoutFlow({ ...request, direction: undefined }, 1600).direction).toBe("left-to-right");
  expect(layoutFlow({ ...request, direction: "top-down" }, 1600).direction).toBe("top-down");
});

test("wraps short labels on the edge and numbers only long labels", () => {
  const long = "The connection returns a detailed response";
  const edges = layoutFlow({ ...request, edges: [...request.edges, { from: "db", to: "db", label: long },
    { from: "browser", to: "app" }] }, 300).edges;
  expect(edges[0]?.pill?.text).toBe("HTTPS");
  expect(edges[2]?.pill?.text).toBe("Truy vấn\ndữ liệu");
  expect(edges[6]).toMatchObject({ label: long, pill: { text: "1" }, legendNumber: 1 });
  expect(edges[7]?.pill).toBeUndefined();
  expect(edges.filter((edge) => edge.legendNumber !== undefined)).toHaveLength(1);
});

test("lays out streamed nodes before their outgoing edges have both endpoints", () => {
  const partial = (count: number) => layoutFlow(partialA2uiFlow({ ...request, nodes: request.nodes.slice(0, count) })!, 300);
  expect(partial(1).nodes.map(({ label }) => label)).toEqual(["Browser"]);
  expect(partial(1).edges).toHaveLength(0);
  expect(partial(2).nodes.map(({ label }) => label)).toEqual(["Browser", "Load balancer"]);
  expect(partial(2).edges.map(({ label }) => label)).toEqual(["HTTPS", "Response"]);
});

function overlaps(a: Rectangle, b: Rectangle) {
  return a.x < b.x + b.width && b.x < a.x + a.width && a.y < b.y + b.height && b.y < a.y + a.height;
}

type Rectangle = { x: number; y: number; width: number; height: number };

test.each([300, 1600])("keeps the six paired paths and labels clear of nodes and arrowheads at width %i", (width) => {
  const flow = layoutFlow(request, width);
  const horizontal = flow.direction === "left-to-right";
  const cross = horizontal ? 1 : 0;
  const along = horizontal ? 0 : 1;
  const arrows: Rectangle[] = [];
  const lanes = flow.edges.map(({ path }) => {
    const [start, arrow] = path.slice(2).split(" M ");
    const points = start!.match(/-?[\d.]+/g)!.map(Number);
    const [x1, y1, x2, y2, x3, y3] = arrow!.match(/-?[\d.]+/g)!.map(Number) as [number, number, number, number, number, number];
    arrows.push({ x: Math.min(x1, x2, x3), y: Math.min(y1, y2, y3), width: Math.max(x1, x2, x3) - Math.min(x1, x2, x3),
      height: Math.max(y1, y2, y3) - Math.min(y1, y2, y3) });
    expect(points[cross]).toBe(points[cross + 6]);
    return { cross: points[cross], start: points[along], end: points[along + 6] };
  });
  for (const [out, back] of [[0, 3], [1, 5], [2, 4]] as const) {
    expect(lanes[out]!.start).toBe(lanes[back]!.end);
    expect(lanes[out]!.end).toBe(lanes[back]!.start);
    expect(lanes[out]!.cross).not.toBe(lanes[back]!.cross);
  }
  const labels = flow.edges.map(({ pill }) => pill!);
  const nodes = flow.nodes.map(({ x, y }) => ({ x, y, width: flow.nodeWidth, height: flow.nodeHeight }));
  for (const [index, pill] of labels.entries()) {
    expect([...nodes, ...arrows, ...labels.slice(index + 1)].some((box) => overlaps(pill, box))).toBe(false);
    expect(pill.x).toBeGreaterThanOrEqual(0);
    expect(pill.x + pill.width).toBeLessThanOrEqual(flow.width);
  }
});

test("routes a pair that skips layers outside intervening nodes", () => {
  const flow = layoutFlow({ ...request, edges: [...request.edges, { from: "browser", to: "db", label: "Direct" },
    { from: "db", to: "browser", label: "Return" }] }, 300);
  const nodeRight = Math.max(...flow.nodes.map(({ x }) => x + flow.nodeWidth));
  const [direct, back] = flow.edges.slice(-2);
  expect(direct?.pill?.x).toBeGreaterThan(nodeRight);
  expect(back?.pill?.x).toBeGreaterThan(direct!.pill!.x + direct!.pill!.width);
  expect(back!.pill!.x + back!.pill!.width).toBeLessThan(flow.width);
});

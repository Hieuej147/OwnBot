import { describe, expect, test } from "vitest";
import { axisLimits, chartData, stackedValues, type Chart } from "./chart-data";

describe("mobile chart data", () => {
  test.each(["bar", "stackedBar", "horizontalBar", "line", "area", "stackedArea"] as const)(
    "maps %s without dropping a single point or overflowing large signed values", (kind) => {
      const plot = chartData({ kind, title: "Usage", unit: "ms", series: ["Read", "Write"], points: [{ label: "Monday", values: [1e308, -1e308] }] });
      if (!plot.points) throw new Error("Expected category points");
      expect(plot.columns).toEqual(["Category", "Read (ms)", "Write (ms)"]);
      expect(plot.rows[0]?.values).toEqual([1e308, -1e308]);
      expect(plot.points).toEqual([{ label: "Monday", values: [1, -1] }]);
      expect(plot.series.map((entry) => entry.kind)).toEqual(Array(2).fill(kind === "line" ? "line" : kind.endsWith("Area") || kind === "area" ? "area" : "bar"));
    },
  );

  test("retains combo marks, independent axes, and exact values in the table", () => {
    const plot = chartData({
      kind: "combo", title: "Totals", unit: "USD", secondaryUnit: "%", points: [{ label: "Monday", values: [1e308, -0.00001] }],
      series: [{ label: "Sales", kind: "bar" }, { label: "Change", kind: "line", axis: "secondary" }],
    });
    expect(plot.columns).toEqual(["Category", "Sales (USD)", "Change (%)"]);
    expect(plot.rows[0]?.values).toEqual([1e308, -0.00001]);
    expect(plot.points?.[0]?.values).toEqual([1, -1]);
    expect(plot.series).toEqual([{ label: "Sales", kind: "bar", secondary: false }, { label: "Change", kind: "line", secondary: true }]);
  });

  test("uses separate positive and negative baselines for stacks", () => {
    expect(stackedValues([3, -5, -2, 4, 6])).toEqual([3, -5, -7, 7, 13]);
  });

  test("keeps a finite positive axis step for zero, empty and all-negative plots", () => {
    expect(axisLimits([]).stepValue).toBe(0.25);
    expect(axisLimits([0]).stepValue).toBe(0.25);
    expect(axisLimits([-9, -2])).toEqual({ maxValue: 9, stepValue: 2.25, mostNegativeValue: -9, noOfSectionsBelowXAxis: 4 });
  });

  test("keeps pie and scatter tables complete while plotting bounded values", () => {
    const pie = chartData({ title: "Totals", kind: "pie", slices: Array.from({ length: 24 }, (_, index) => ({ label: String(index), value: 1e308 })) });
    expect(pie.slices).toHaveLength(20);
    expect(pie.slices?.at(-1)).toEqual({ label: "Other", value: 5 });
    expect(pie.rows).toHaveLength(24);
    const scatter = chartData({ title: "Events", kind: "scatter", xLabel: "Hours", yLabel: "Temperature",
      series: [{ label: "A", points: [{ x: -1e308, y: 1e-90 }] }] });
    expect(scatter.columns).toEqual(["Series", "Hours", "Temperature"]);
    expect(scatter.kind === "scatter" && scatter.series[0]?.points).toEqual([{ x: -1, y: 1 }]);
    expect(scatter.rows).toEqual([{ label: "A", values: [-1e308, 1e-90] }]);
  });

  test.each<Chart>([
    { kind: "pie", title: "No slices", slices: [] },
    { kind: "scatter", title: "No events", series: [] },
    { kind: "line", title: "No points", series: ["Total"], points: [] },
  ])("allows an empty streaming $kind", (chart) => {
    expect(chartData(chart).rows).toEqual([]);
  });

  test("keeps all data rows and both plot endpoints when sampling", () => {
    const points = Array.from({ length: 1000 }, (_, index) => ({ label: String(index), values: [index] }));
    const plot = chartData({ title: "Activity", kind: "bar", points, series: ["Total"] });
    expect(plot.rows).toHaveLength(1000);
    expect(plot.points).toHaveLength(240);
    expect(plot.points?.[0]).toEqual(points[0]);
    expect(plot.points?.at(-1)).toEqual(points.at(-1));
  });
});

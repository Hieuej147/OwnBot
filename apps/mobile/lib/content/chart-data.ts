import type { a2uiCatalog } from "@ownbot/contracts";
import type { TableRow } from "@ownbot/client-core";

export type Chart = ReturnType<typeof a2uiCatalog.chart.data.parse>;
type Series = { label: string; kind: "bar" | "line" | "area"; secondary?: boolean };

function sample<T>(items: T[], limit: number) {
  if (items.length <= limit) return items;
  return Array.from({ length: limit }, (_, i) => items[Math.round(i * (items.length - 1) / (limit - 1))]!);
}

function scaleOf(values: number[]) {
  const magnitude = values.reduce((max, value) => Math.max(max, Math.abs(value)), 0);
  return magnitude > 1e6 || (magnitude > 0 && magnitude < 0.1) ? magnitude : 1;
}

export function chartData(chart: Chart) {
  if (chart.kind === "pie") {
    const { slices, unit } = chart;
    const sorted = [...slices].sort((a, b) => b.value - a.value);
    const scale = scaleOf(slices.map(({ value }) => value));
    const drawn = (slices.length <= 20 ? slices : sorted.slice(0, 19))
      .map(({ label, value }) => ({ label, value: value / scale }));
    if (slices.length > 20) {
      drawn.push({ label: "Other", value: sorted.slice(19).reduce((sum, { value }) => sum + value / scale, 0) });
    }
    return {
      kind: chart.kind, columns: ["Category", unit ? `Value (${unit})` : "Value"],
      rows: slices.map(({ label, value }) => ({ label, values: [value] })),
      slices: drawn.filter(({ value }) => value > 0),
    };
  }

  if (chart.kind === "scatter") {
    const rows = chart.series.flatMap(({ label, points }) => points.map(({ x, y }) => ({ label, values: [x, y] })));
    const xScale = scaleOf(rows.map(({ values }) => values[0]!));
    const yScale = scaleOf(rows.map(({ values }) => values[1]!));
    return {
      kind: chart.kind, columns: ["Series", chart.xLabel ?? "X", chart.yLabel ?? "Y"], rows, xScale, yScale,
      series: chart.series.map(({ label, points }) => ({
        label,
        points: sample(points, Math.max(2, Math.floor(240 * points.length / (rows.length || 1))))
          .map(({ x, y }) => ({ x: x / xScale, y: y / yScale })),
      })),
    };
  }

  const series: Series[] = chart.kind === "combo"
    ? chart.series.map(({ label, kind, axis }) => ({ label, kind, secondary: axis === "secondary" }))
    : chart.series.map((label) => ({
        label, kind: chart.kind === "line" ? "line" : chart.kind === "area" || chart.kind === "stackedArea" ? "area" : "bar",
      }));
  const rows: TableRow[] = chart.points;
  const unitFor = (entry: Series) => entry.secondary && chart.kind === "combo" ? chart.secondaryUnit ?? "right axis" : chart.unit;
  const columns = ["Category", ...series.map((entry) => {
    const unit = unitFor(entry);
    return unit ? `${entry.label} (${unit})` : entry.label;
  })];
  const scale = scaleOf(chart.points.flatMap(({ values }) => values.filter((_, i) => !series[i]?.secondary)));
  const secondaryScale = scaleOf(chart.points.flatMap(({ values }) => values.filter((_, i) => series[i]?.secondary)));
  const limit = chart.kind === "horizontalBar" ? 18 : Math.max(16, Math.floor(240 / series.length));
  const points = sample(chart.points, limit).map(({ label, values }) => ({
    label,
    values: values.map((value, i) => value / (series[i]?.secondary ? secondaryScale : scale)),
  }));
  return { kind: chart.kind, columns, rows, series, points, scale, secondaryScale };
}

export function stackedValues(values: number[]) {
  let above = 0;
  let below = 0;
  return values.map((value) => value >= 0 ? (above += value) : (below += value));
}

export function axisLimits(values: number[]) {
  const min = Math.min(0, ...values);
  const max = Math.max(0, ...values);
  const step = Math.max(max, -min) / 4 || 0.25;
  const below = Math.ceil(-min / step);
  return { maxValue: step * 4, stepValue: step, mostNegativeValue: -step * below, noOfSectionsBelowXAxis: below };
}

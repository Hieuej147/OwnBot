import { useId, useMemo } from "react";
import type { a2uiCatalog } from "@ownbot/contracts";
import {
  Area, Bar, CartesianGrid, ComposedChart, Legend, Line, Pie, PieChart,
  ResponsiveContainer, Scatter, ScatterChart, Symbols, Tooltip, XAxis, YAxis,
} from "recharts";

type Chart = ReturnType<typeof a2uiCatalog.chart.data.parse>;
type CategoryChart = Extract<Chart, { points: unknown }>;
type Point = CategoryChart["points"][number];

const dashes = [undefined, "6 3", "2 3", "9 4", "5 2 2 2", "8 2 2 2", "8 2 2 2 2 2", "3 6", "11 3 4 3", "4 2 4 5", "2 2 2 5", "13 5"];
const markers = ["circle", "square", "diamond", "triangle", "star", "cross"] as const;
const axis = { axisLine: false, tickLine: false, tick: { fill: "var(--muted-foreground)" } };
const tooltip = <Tooltip
  contentStyle={{ background: "var(--popover)", color: "var(--popover-foreground)", borderColor: "var(--border)", borderRadius: 8 }}
  labelStyle={{ color: "var(--popover-foreground)" }} itemStyle={{ color: "var(--popover-foreground)" }} />;

function color(index: number) {
  return `var(--a2ui-series-${index % 12 + 1})`;
}

const patternFill = (id: string, index: number) => `url(#${id}-${index})`;

/** Four directions and five stroke patterns distinguish even the 20 slices of a grouped pie. */
function patternDefs(id: string, count: number) {
  const strokes = ["M0 2H8", "M0 2H4", "M0 2H8 M0 5H8", "M0 2H8 M2 5H6", "M0 2H4 M4 6H8"];
  return <defs>{Array.from({ length: count }, (_, index) =>
    <pattern key={index} id={`${id}-${index}`} width={8} height={8} patternUnits="userSpaceOnUse"
      patternTransform={`rotate(${(index % 4) * 45})`}>
      <rect width={8} height={8} fill={color(index)} />
      <path d={strokes[Math.floor(index / 4)]} stroke="var(--card)" strokeWidth={1.25} />
    </pattern>)}</defs>;
}

function scatterMark(index: number, cx?: number, cy?: number) {
  const tone = color(index);
  return <Symbols type={markers[index % markers.length]!} cx={cx ?? 0} cy={cy ?? 0} size={80}
    fill={index < markers.length ? tone : "var(--card)"} stroke={tone} strokeWidth={1.5} />;
}

function PlotLegend({ labels, patternId, scatter, barSeries }: {
  labels: string[]; patternId?: string; scatter?: boolean; barSeries?: boolean[];
}) {
  return <ul className="flex max-h-20 flex-wrap justify-center gap-x-3 gap-y-1 overflow-auto pt-1 text-xs text-card-foreground">
    {labels.map((label, index) => <li key={index} className="flex min-w-0 max-w-full items-center gap-1 break-words">
      <svg width={34} height={14} className="shrink-0" aria-hidden="true">
        {patternId && (barSeries?.[index] ?? true) ? <rect x={2} y={1} width={30} height={12} fill={patternFill(patternId, index)} />
          : scatter ? scatterMark(index, 17, 7)
            : <path d="M1 7H33" stroke={color(index)} strokeWidth={2} strokeDasharray={dashes[index]} />}
      </svg>
      <span className="min-w-0 wrap-anywhere">{label}</span>
    </li>)}
  </ul>;
}

function takeEvenly<T>(items: T[], limit: number): T[] {
  if (items.length <= limit) return items;
  return Array.from({ length: limit }, (_, index) => items[Math.round(index * (items.length - 1) / (limit - 1))]!);
}

/** Preserve the order, endpoints and bucket extrema of each line or area. */
function sampleTrends(points: Point[], channels: number, stacked: boolean, budget = 720) {
  if (points.length <= budget) return points;
  const values = (point: Point) => stacked
    ? [...point.values, point.values.reduce((sum, value) => sum + Math.max(0, value), 0),
      point.values.reduce((sum, value) => sum + Math.min(0, value), 0)]
    : point.values;
  const width = channels + (stacked ? 2 : 0);
  const buckets = Math.floor((budget - 2) / (2 * width));
  const indices = new Set([0, points.length - 1]);
  const projected = points.map(values);
  for (let bucket = 0; bucket < buckets; bucket++) {
    const start = 1 + Math.floor(bucket * (points.length - 2) / buckets);
    const end = 1 + Math.floor((bucket + 1) * (points.length - 2) / buckets);
    for (let series = 0; series < width; series++) {
      let min = start;
      let max = start;
      for (let i = start + 1; i < end; i++) {
        if (projected[i]![series]! < projected[min]![series]!) min = i;
        if (projected[i]![series]! > projected[max]![series]!) max = i;
      }
      indices.add(min);
      indices.add(max);
    }
  }
  return [...indices].sort((a, b) => a - b).map((index) => points[index]!);
}

function CategoryPlot({ chart }: { chart: CategoryChart }) {
  const { kind, points } = chart;
  const combo = chart.kind === "combo" ? chart : undefined;
  const series = chart.kind === "combo" ? chart.series.map(({ label }) => label) : chart.series;
  const patternId = useId();
  const bars = kind === "bar" || kind === "stackedBar" || kind === "horizontalBar";
  const barSeries = combo?.series.map((entry) => entry.kind === "bar");
  const barCount = bars ? series.length : barSeries?.filter(Boolean).length ?? 0;
  const secondary = combo?.series.some((entry) => entry.axis === "secondary");
  const horizontal = kind === "horizontalBar";
  const stacked = kind === "stackedBar" || kind === "stackedArea";
  const data = useMemo(() => {
    const budget = barCount ? Math.min(horizontal ? 30 : 120, Math.floor(720 / barCount)) : 720;
    return barCount === series.length ? takeEvenly(points, budget) : sampleTrends(points, series.length, stacked, budget);
  }, [barCount, horizontal, points, series.length, stacked]);
  return <>
    <div aria-hidden="true" className={horizontal ? "min-w-0 text-xs" : "h-52 min-w-0 text-xs sm:h-64"}
      style={horizontal ? { height: Math.max(190, data.length * 24 + 44) } : undefined}>
      <ResponsiveContainer minWidth={0}>
        <ComposedChart data={data} accessibilityLayer={false} layout={horizontal ? "vertical" : "horizontal"} stackOffset="sign"
          margin={{ top: 6, right: 12, bottom: 0, left: 0 }}>
          {barCount > 0 && patternDefs(patternId, series.length)}
          <CartesianGrid vertical={horizontal} horizontal={!horizontal} stroke="var(--border)" />
          {horizontal ? <>
            <XAxis {...axis} type="number" />
            <YAxis {...axis} type="category" dataKey="label" width={110} minTickGap={4} />
          </> : <>
            <XAxis {...axis} dataKey="label" minTickGap={16} />
            <YAxis {...axis} type="number" width={44} hide={combo?.series.every((entry) => entry.axis === "secondary") ?? false} />
            {secondary && <YAxis {...axis} yAxisId="secondary" orientation="right" type="number" width={44} />}
          </>}
          {tooltip}
          {series.length > 1 && <Legend content={<PlotLegend labels={series} {...(barCount ? { patternId } : {})}
            {...(barSeries ? { barSeries } : {})} />} />}
          {series.map((name, index) => {
            const dataKey = `values[${index}]`;
            const tone = color(index);
            const stackId = stacked ? "total" : undefined;
            const yAxisId = combo?.series[index]?.axis === "secondary" ? "secondary" : 0;
            const unit = yAxisId === "secondary" ? combo?.secondaryUnit : combo?.unit;
            if (bars || barSeries?.[index]) return <Bar key={index} dataKey={dataKey} name={name} yAxisId={yAxisId}
              stackId={stackId} fill={patternFill(patternId, index)} isAnimationActive={false} {...(unit ? { unit } : {})} />;
            if (kind !== "line" && !combo) return <Area key={index} dataKey={dataKey} name={name} stackId={stackId}
              fill={tone} stroke={tone} strokeWidth={2} strokeDasharray={dashes[index]} fillOpacity={stacked ? 0.8 : 0.24} isAnimationActive={false} />;
            return <Line key={index} dataKey={dataKey} name={name} yAxisId={yAxisId} stroke={tone} strokeWidth={2}
              strokeDasharray={dashes[index]} dot={data.length <= 20} isAnimationActive={false} {...(unit ? { unit } : {})} />;
          })}
        </ComposedChart>
      </ResponsiveContainer>
    </div>
    {data.length < points.length && <p className="text-xs text-muted-foreground">Plot shows {data.length} of {points.length} points. All points are in the table.</p>}
  </>;
}

function PiePlot({ slices }: { slices: Extract<Chart, { kind: "pie" }>["slices"] }) {
  const patternId = useId();
  const data = useMemo(() => {
    if (slices.length <= 20) return slices;
    const sorted = [...slices].sort((a, b) => b.value - a.value);
    return [...sorted.slice(0, 19), { label: `Other (${sorted.length - 19} categories)`, value: sorted.slice(19).reduce((sum, slice) => sum + slice.value, 0) }];
  }, [slices]);
  return <>
    <div aria-hidden="true" className="h-52 min-w-0 text-xs sm:h-64">
      <ResponsiveContainer minWidth={0}>
        <PieChart accessibilityLayer={false}>
          {patternDefs(patternId, data.length)}
          <Pie data={data.map((slice, index) => ({ ...slice, fill: patternFill(patternId, index) }))} dataKey="value" nameKey="label"
            stroke="var(--card)" outerRadius="86%" isAnimationActive={false} />
          {tooltip}
          {data.length > 1 && <Legend content={<PlotLegend labels={data.map(({ label }) => label)} patternId={patternId} />} />}
        </PieChart>
      </ResponsiveContainer>
    </div>
    {data.length < slices.length && <p className="text-xs text-muted-foreground">The pie groups smaller categories. All categories are in the table.</p>}
  </>;
}

function ScatterPlot({ chart }: { chart: Extract<Chart, { kind: "scatter" }> }) {
  const total = chart.series.reduce((sum, entry) => sum + entry.points.length, 0);
  const data = useMemo(() => chart.series.map(({ label, points }) => ({
    label, points: takeEvenly(points, Math.max(2, Math.floor(720 * points.length / total))),
  })), [chart.series, total]);
  const drawn = data.reduce((sum, entry) => sum + entry.points.length, 0);
  return <>
    <div aria-hidden="true" className="h-52 min-w-0 text-xs sm:h-64">
      <ResponsiveContainer minWidth={0}>
        <ScatterChart accessibilityLayer={false} margin={{ top: 6, right: 12, bottom: 6, left: 0 }}>
          <CartesianGrid stroke="var(--border)" />
          <XAxis {...axis} dataKey="x" name={chart.xLabel ?? "X"} type="number" domain={["dataMin", "dataMax"]} />
          <YAxis {...axis} dataKey="y" name={chart.yLabel ?? "Y"} type="number" domain={["dataMin", "dataMax"]} width={44} />
          {tooltip}
          {data.length > 1 && <Legend content={<PlotLegend labels={data.map(({ label }) => label)} scatter />} />}
          {data.map(({ label, points }, index) => <Scatter key={index} name={label} data={points}
            fill={color(index)} shape={({ cx, cy }: { cx?: number; cy?: number }) => scatterMark(index, cx, cy)} isAnimationActive={false} />)}
        </ScatterChart>
      </ResponsiveContainer>
    </div>
    {drawn < total && <p className="text-xs text-muted-foreground">Plot shows {drawn} of {total} points. All points are in the table.</p>}
  </>;
}

export default function ChartPlot({ chart }: { chart: Chart }) {
  if (chart.kind === "pie") return <PiePlot slices={chart.slices} />;
  if (chart.kind === "scatter") return <ScatterPlot chart={chart} />;
  return <CategoryPlot chart={chart} />;
}

import { useMemo, useState } from "react";
import { ScrollView, View } from "react-native";
import { Text } from "../shared/text";
import { BarChart, BubbleChart, LineChart, PieChart, type DataSet } from "react-native-gifted-charts";
import Svg, { Polyline } from "react-native-svg";
import { useTheme } from "../../lib/appearance/theme";
import { axisLimits, chartData, stackedValues, type Chart } from "../../lib/content/chart-data";
import { DataTable } from "./data-table";
import { Disclosure } from "./primitives";

const palette = ["#4f83cc", "#df8754", "#469b83", "#b775be", "#ab943b", "#da6d80", "#859d49", "#6e83c5", "#a28268", "#4d9bab", "#b68b49", "#9b86be"];
const color = (index: number) => palette[index % palette.length]!;
const labelWidth = 54;
/** The library starts a label at its bar's left edge. This centers it under the bars it names. */
const centered = (barsWidth: number) => ({ transform: [{ translateX: (barsWidth - labelWidth) / 2 }] });
const format = (value: number) => Number(value.toPrecision(3)).toString();
const scaleLabel = (scale: number) => (label: string) => format(Number(label) * scale);
type Category = Extract<ReturnType<typeof chartData>, { points: unknown }>;

function Legend({ labels }: { labels: string[] }) {
  if (labels.length < 2) return null;
  return <View className="flex-row flex-wrap gap-2">
    {labels.map((label, index) => <View key={index} className="shrink flex-row items-center gap-1.5">
      <View className="size-2.25 rounded-xs" style={{ backgroundColor: color(index) }} />
      <Text className="shrink text-foreground">{label}</Text>
    </View>)}
  </View>;
}

export function Trend({ values }: { values: number[] }) {
  const theme = useTheme();
  const scale = Math.max(...values.map(Math.abs)) || 1;
  const scaled = values.map((value) => value / scale);
  const minimum = Math.min(...scaled);
  const range = Math.max(...scaled) - minimum;
  const points = scaled.map((value, i) => `${1 + 62 * i / (scaled.length - 1)},${range ? 19 - 18 * (value - minimum) / range : 10}`).join(" ");
  return <Svg width={64} height={20} accessible accessibilityLabel={`Trend from ${values[0]} to ${values.at(-1)}`}>
    <Polyline points={points} fill="none" stroke={theme.secondary} strokeWidth={1.5} />
  </Svg>;
}

function ChartLines({ plot, width }: { plot: Category; width: number }) {
  const theme = useTheme();
  const stacked = plot.kind === "stackedArea";
  const points = stacked ? plot.points.map((point) => ({ ...point, values: stackedValues(point.values) })) : plot.points;
  const dataSet: DataSet[] = plot.series.map((entry, i) => ({
    color: color(i), thickness: 2, strokeDashArray: i ? [4 + i % 3, 3] : [],
    hideDataPoints: points.length > 16, dataPointsRadius: 3, dataPointsColor: color(i),
    areaChart: entry.kind === "area", startFillColor: color(i), endFillColor: color(i),
    startOpacity: stacked ? 0.85 : 0.22, endOpacity: stacked ? 0.85 : 0.22,
    data: points.map(({ values, label }, index) => ({ value: values[i] ?? 0, label: labelAt(label, index, points.length) })),
  }));
  if (stacked) dataSet.reverse();
  const domain = axisLimits(points.flatMap(({ values }) => values));
  return <LineChart isAnimated={false} animateOnDataChange={false} dataSet={dataSet} width={width - 49} height={110} initialSpacing={12} endSpacing={14}
    adjustToWidth disableScroll rulesColor={theme.border} xAxisColor={theme.border} yAxisColor={theme.border}
    yAxisTextStyle={{ color: theme.secondary, fontSize: 9 }} xAxisLabelTextStyle={{ color: theme.secondary, fontSize: 9 }}
    yAxisLabelWidth={38} noOfSections={4} formatYLabel={scaleLabel(plot.scale)} {...domain} />;
}

function labelAt(label: string, index: number, size: number) {
  return index % Math.max(1, Math.ceil(size / 4)) === 0 ? label.slice(0, 10) : "";
}

function ChartBars({ plot, width }: { plot: Category; width: number }) {
  const theme = useTheme();
  const stacked = plot.kind === "stackedBar";
  const horizontal = plot.kind === "horizontalBar";
  const domain = axisLimits(plot.points.flatMap(({ values }) => stacked ? stackedValues(values) : values));
  const groupWidth = Math.max(20, Math.floor((width - 52) / plot.points.length));
  const barWidth = stacked ? Math.min(22, groupWidth - 6) : Math.max(2, Math.min(18, Math.floor((groupWidth - 6) / plot.series.length)));
  const data = plot.points.flatMap(({ label, values }, index) => values.map((value, i) => ({
    value, frontColor: color(i), label: i === 0 ? (horizontal ? label.slice(0, 12) : labelAt(label, index, plot.points.length)) : "",
    spacing: i < values.length - 1 ? 1 : Math.max(3, groupWidth - barWidth * values.length - values.length + 1),
  })));
  const stackData = plot.points.map(({ label, values }, index) => ({
    label: labelAt(label, index, plot.points.length), stacks: values.map((value, i) => ({ value, color: color(i) })),
  }));
  const chart = <BarChart isAnimated={false} {...(stacked ? { stackData } : { data })} horizontal={horizontal} barWidth={barWidth}
    width={horizontal ? Math.max(126, plot.points.length * groupWidth) : width - 47} height={horizontal ? 100 : 110}
    {...(horizontal ? {} : { labelWidth })} initialSpacing={Math.max(6, (labelWidth - barWidth) / 2)}
    spacing={stacked ? groupWidth - barWidth : 4} endSpacing={4} noOfSections={4}
    rulesColor={theme.border} xAxisColor={theme.border} yAxisColor={theme.border}
    yAxisTextStyle={{ color: theme.secondary, fontSize: 9 }}
    xAxisLabelTextStyle={{ color: theme.secondary, fontSize: 9, ...(horizontal ? {} : centered(stacked ? barWidth : barWidth * plot.series.length)) }}
    yAxisLabelWidth={38} formatYLabel={scaleLabel(plot.scale)} nestedScrollEnabled {...domain} />;
  return horizontal ? <ScrollView nestedScrollEnabled className="max-h-72.5">{chart}</ScrollView> : chart;
}

function ComboPlot({ plot, width }: { plot: Category; width: number }) {
  const theme = useTheme();
  const indexed = plot.series.map((series, index) => ({ ...series, index }));
  const bars = indexed.filter(({ kind }) => kind === "bar");
  const lines = indexed.filter(({ kind }) => kind === "line");
  const bothAxes = indexed.some(({ secondary }) => secondary);
  const primary = axisLimits(plot.points.flatMap(({ values }) => values.filter((_, i) => !indexed[i]?.secondary)));
  const secondary = axisLimits(plot.points.flatMap(({ values }) => values.filter((_, i) => indexed[i]?.secondary)));
  const below = Math.max(primary.noOfSectionsBelowXAxis, secondary.noOfSectionsBelowXAxis);
  const chartWidth = width - (bothAxes ? 82 : 45);
  const barSeries = bars.length ? bars : [{ index: -1, secondary: false }];
  const groupWidth = chartWidth / plot.points.length;
  const barWidth = Math.min(16, Math.max(1, groupWidth * 0.72 / barSeries.length));
  const inside = barWidth / 6;
  const groupGap = Math.max(0, groupWidth - barWidth * barSeries.length - inside * (barSeries.length - 1));
  const initialSpacing = groupGap / 2;
  const lineData = (index: number) => plot.points.map(({ values }) => ({ value: values[index] ?? 0 }));
  const lineConfig = (entry: typeof indexed[number]) => ({
    isAnimated: false,
    color: color(entry.index), ...(entry.secondary ? { strokeDashArray: [5, 3] } : {}), thickness: 2, isSecondary: !!entry.secondary,
    dataPointsRadius: 3, dataPointsColor: color(entry.index), hideDataPoints: plot.points.length > 16,
    initialSpacing: initialSpacing + (barSeries.length - 1) * (barWidth + inside) / 2,
    spacing: groupWidth - barWidth,
  });
  const layers = Array.from({ length: Math.max(1, Math.ceil(lines.length / 2)) }, (_, index) => lines.slice(index * 2, index * 2 + 2));
  return <View>
    {layers.map(([first, second], index) => {
      const overlay = index !== 0;
      const ink = overlay ? "transparent" : theme.secondary;
      const border = overlay ? "transparent" : theme.border;
      const data = plot.points.flatMap(({ label, values }, row) => barSeries.map((entry, i) => ({
        value: values[entry.index] ?? 0, isSecondary: !!entry.secondary, disablePress: true,
        frontColor: overlay || entry.index === -1 ? "transparent" : color(entry.index),
        label: !overlay && i === 0 ? labelAt(label, row, plot.points.length) : "",
        spacing: i === barSeries.length - 1 ? groupGap : inside,
      })));
      return <View pointerEvents="none" key={index} className={overlay ? "absolute top-0 left-0" : undefined}>
        <BarChart isAnimated={false} data={data} width={chartWidth} height={110} barWidth={barWidth} initialSpacing={initialSpacing} endSpacing={0}
          labelWidth={labelWidth}
          noOfSections={4} {...primary} noOfSectionsBelowXAxis={below} disableScroll
          rulesColor={border} yAxisColor={border} xAxisColor={border} yAxisLabelWidth={38}
          yAxisTextStyle={{ color: ink, fontSize: 9 }} xAxisLabelTextStyle={{ color: ink, fontSize: 9, ...centered(groupWidth - groupGap) }}
          formatYLabel={scaleLabel(plot.scale)}
          {...(bothAxes ? { secondaryYAxis: { ...secondary, noOfSectionsBelowXAxis: below, yAxisLabelWidth: 36,
            formatYLabel: scaleLabel(plot.secondaryScale), yAxisTextStyle: { color: ink, fontSize: 9 }, yAxisColor: border } } : {})}
          {...(first ? { showLine: true, lineData: lineData(first.index), lineConfig: lineConfig(first) } : {})}
          {...(second ? { lineData2: lineData(second.index), lineConfig2: lineConfig(second) } : {})} />
      </View>;
    })}
  </View>;
}

function ScatterPlot({ plot, width }: { plot: Extract<ReturnType<typeof chartData>, { kind: "scatter" }>; width: number }) {
  const theme = useTheme();
  const points = plot.series.flatMap((entry) => entry.points);
  const x = axisLimits(points.map((point) => point.x));
  const y = axisLimits(points.map((point) => point.y));
  return <BubbleChart scatterChart dataSet={plot.series.flatMap(({ points: values }, i) => values.length
    ? [{ data: values.map((point) => ({ ...point, r: 3, bubbleColor: color(i) })) }] : [])}
    width={width - 55} height={110} initialSpacing={6} endSpacing={6} disableScroll bubblesRadius={3}
    xNoOfSections={4} yNoOfSections={4} maxX={x.maxValue} xStepValue={x.stepValue}
    maxY={y.maxValue} yStepValue={y.stepValue} mostNegativeY={y.mostNegativeValue}
    noOfSectionsBelowXAxis={y.noOfSectionsBelowXAxis} autoRoundLabels={false}
    formatXLabel={scaleLabel(plot.xScale)} formatYLabel={scaleLabel(plot.yScale)}
    rulesColor={theme.border} xAxisColor={theme.border} yAxisColor={theme.border}
    yAxisTextStyle={{ color: theme.secondary, fontSize: 9 }} xAxisTextNumberOfLines={1}
    xAxisLabelTextStyle={{ color: theme.secondary, fontSize: 9 }} yAxisLabelWidth={38} />;
}

export function ChartView({ chart }: { chart: Chart }) {
  const [width, setWidth] = useState(0);
  const plot = useMemo(() => chartData(chart), [chart]);
  const count = plot.rows.length;
  const kind = { bar: "Bar", stackedBar: "Stacked bar", horizontalBar: "Horizontal bar", line: "Line", area: "Area",
    stackedArea: "Stacked area", pie: "Pie", combo: "Combination", scatter: "Scatter" }[plot.kind];
  const labels = plot.kind === "pie" ? plot.slices.map(({ label }) => label) : plot.series.map(({ label }) => label);
  const summary = `${kind} chart, ${chart.title}. ${count} ${count === 1 ? "row" : "rows"}. ${plot.columns.slice(1).join(", ")}`;
  return <View className="gap-2" onLayout={({ nativeEvent }) => setWidth(nativeEvent.layout.width)}>
    <View accessible accessibilityRole="image" accessibilityLabel={summary}>
      <View importantForAccessibility="no-hide-descendants" accessibilityElementsHidden className="gap-2">
        {count > 0 && width >= 145 && (plot.kind === "pie" ? (plot.slices.length > 0 ? <PieChart isAnimated={false}
          radius={Math.min(82, width / 2 - 8)} data={plot.slices.map((slice, i) => ({ value: slice.value, color: color(i) }))} />
          : <Text className="text-muted-foreground">All values are zero.</Text>)
          : plot.kind === "scatter" ? <ScatterPlot plot={plot} width={width} />
          : plot.kind === "combo" ? <ComboPlot plot={plot} width={width} />
          : plot.kind === "line" || plot.kind === "area" || plot.kind === "stackedArea"
            ? <ChartLines plot={plot} width={width} /> : <ChartBars plot={plot} width={width} />)}
        {count > 0 && <Legend labels={labels} />}
        {!count && <Text className="text-muted-foreground">No data.</Text>}
        {plot.points && plot.points.length < count && <Text className="text-muted-foreground">
          Plot shows {plot.points.length} of {count} points.
        </Text>}
      </View>
    </View>
    <Disclosure label="Data"><DataTable title={chart.title} columns={plot.columns} rows={plot.rows} /></Disclosure>
  </View>;
}

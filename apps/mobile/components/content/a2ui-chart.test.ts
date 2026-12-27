import { expect, test, vi } from "vitest";
import { ChartView } from "./a2ui-chart";
import { DataTable } from "./data-table";
import { VisualFallback } from "./visual-fallback";
import { Disclosure } from "./primitives";

vi.mock("react", async (load) => ({
  ...await load<typeof import("react")>(),
  useState: () => [0, () => {}],
  useMemo: (build: () => unknown) => build(),
}));
vi.mock("react-native", () => ({ Text: "Text", View: "View", ScrollView: "ScrollView" }));
vi.mock("react-native-gifted-charts", () => ({ BarChart: "BarChart", LineChart: "LineChart", PieChart: "PieChart", BubbleChart: "BubbleChart" }));
vi.mock("react-native-svg", () => ({ default: "Svg", Polyline: "Polyline" }));
vi.mock("../../lib/appearance/theme", () => ({ useTheme: () => ({}) }));
vi.mock("./data-table", () => ({ DataTable: () => null }));
vi.mock("./primitives", () => ({ Disclosure: () => null }));

test("a chart offers its data table even before the plot can measure its width", () => {
  const chart = ChartView({ chart: { title: "Signups", kind: "line", series: ["Count"], points: [{ label: "Monday", values: [14] }] } });
  const data = chart.props.children[1];
  expect(data.type).toBe(Disclosure);
  expect(data.props.label).toBe("Data");
  expect(data.props.children.type).toBe(DataTable);
  expect(data.props.children.props.rows).toEqual([{ label: "Monday", values: [14] }]);
});

test("shows the title and summary when a visual cannot render", () => {
  const fallback = VisualFallback({ title: "Plan details", summary: "Compare annual prices." });
  expect(fallback.props.children.map((child: { props: { children: string } }) => child.props.children))
    .toEqual(["Plan details", "Compare annual prices.", "Could not show this visual"]);
});

import type { A2uiComposition, a2uiCompositionCatalog } from "@ownbot/contracts";

const points = [{ label: "Monday", values: [12, 8] }, { label: "Tuesday", values: [18, 10] }];
const series = ["Online", "In store"];

function chart(kind: string, when: string, data: object = { series, points }) {
  return { when, example: { template: "chart", data: { title: "Orders", kind, ...data }, summary: "Order counts by channel." } };
}

export const uiShowHelp = {
  guidance: "Use real data. Include a short plain-text summary. Data is preserved in full; dense plots sample only the marks they draw.",
  lifecycle: {
    guidance: "Keep surfaceId and revision from successful calls. Use ui_update and ui_close on open A2UI surfaces from this thread, including after a Button click. Both require expectedRevision and return the next revision. An update can replace the full component list or data, set sub-paths in order, and include a new summary. Template sub-paths start with /data. Closing preserves the summary and disables all actions.",
    update: { surfaceId: "<surfaceId>", expectedRevision: 1, dataUpdates: [{ path: "/message", value: "Updated metric" }], summary: "Updated metric." },
    close: { surfaceId: "<surfaceId>", expectedRevision: 2 },
  },
  comparison: {
    when: "Compare options across shared criteria.",
    example: { template: "comparison", data: { title: "Opening hours", columns: ["Closes"], items: [{ label: "Library", values: ["18:00"] }] }, summary: "The library closes at 18:00." },
  },
  stats: {
    when: "Highlight a few standalone metrics.",
    example: { template: "stats", data: { title: "Orders", items: [{ label: "Today", value: "28" }] }, summary: "There were 28 orders today." },
  },
  itinerary: {
    when: "Show timed stops in order.",
    example: { template: "itinerary", data: { title: "Morning route", stops: [{ time: "09:00", label: "Library" }] }, summary: "Start at the library at 09:00." },
  },
  charts: {
    bar: chart("bar", "Compare magnitudes across categories."),
    stackedBar: chart("stackedBar", "Compare totals and their components across categories."),
    horizontalBar: chart("horizontalBar", "Compare categories whose labels need more room."),
    line: chart("line", "Track changes across ordered observations."),
    area: chart("area", "Emphasize magnitude across an ordered axis."),
    stackedArea: chart("stackedArea", "Show how contributions to a total change over time."),
    pie: chart("pie", "Show positive shares of a single total with few categories.", {
      slices: [{ label: "Online", value: 12 }, { label: "In store", value: 8 }],
    }),
    scatter: chart("scatter", "Inspect the relationship between two numeric variables.", {
      xLabel: "Visitors", yLabel: "Orders", series: [{ label: "Online", points: [{ x: 80, y: 12 }, { x: 110, y: 18 }] }],
    }),
  },
  composition: {
    guidance: "Send a flat components array with ID root, a separate data object, and a plain-text summary. Reference children by ID. Use {path: '/key'} to bind a display value, or a relative path such as 'name' inside a collection item.",
    forms: "Use absolute value bindings to existing data model fields. Place controls outside repeated collections. A Button sends a new structured user message with type a2ui_action, the action name, surface ID, and resolved context. You can answer that message like any chat turn. Include only the fields the action needs. Never request credentials or payment details. Use the dedicated tools for questions that pause a run or for approvals.",
    catalog: {
      Column: "children; optional align and justify",
      Row: "children; optional align and justify",
      Card: "child ID",
      List: "children; optional direction (vertical or horizontal)",
      Text: "text; optional variant (h1–h5, body, caption)",
      Divider: "optional axis (horizontal or vertical)",
      Image: "alt and either an HTTP(S) url or an authorized artifactId",
      Video: "Either an HTTP(S) url or an authorized video artifactId from attach_files",
      AudioPlayer: "Either an HTTP(S) url or an authorized audio artifactId from attach_files, with optional description",
      Icon: "name (info, star, calendar, chart, map, clock)",
      Tabs: "tabs array of {title, child}",
      Link: "label and HTTP(S) url",
      Table: "data with the comparison template shape",
      Chart: "data with the chart template shape",
      Stats: "data with the stats template shape",
      Progress: "label and value (0–100)",
      Badge: "label",
      Itinerary: "data with the itinerary template shape",
      TextField: "label, bound string value, optional variant (shortText, longText, number)",
      ChoicePicker: "bound array of selected string values, options [{label, value}], optional label, variant (mutuallyExclusive or multipleSelection), displayStyle (checkbox or chips), filterable",
      CheckBox: "label and bound boolean value",
      Slider: "bound numeric value, max, optional label and min (defaults to 0)",
      DateTimeInput: "bound string value, optional label, enableDate/enableTime and min/max; use YYYY-MM-DD, HH:MM, or YYYY-MM-DDTHH:MM, and an empty string for no value",
      Button: "Text child ID, action {event: {name, context}}, optional variant (primary, default, borderless); context maps names to literal values or {path} bindings",
    } satisfies Record<keyof typeof a2uiCompositionCatalog, string>,
    children: "Use an array of IDs or {componentId, path} to repeat a child for each array item.",
    examples: [
      {
        components: [
          { id: "root", component: "Column", children: ["heading", "totalsCard", "trendCard", "tableCard"] },
          { id: "heading", component: "Text", text: "Order dashboard", variant: "h2" },
          { id: "totalsCard", component: "Card", child: "totals" },
          { id: "totals", component: "Stats", data: { path: "/totals" } },
          { id: "trendCard", component: "Card", child: "trend" },
          { id: "trend", component: "Chart", data: { path: "/trend" } },
          { id: "tableCard", component: "Card", child: "table" },
          { id: "table", component: "Table", data: { path: "/table" } },
        ],
        data: {
          totals: { title: "Order totals", items: [{ label: "Tuesday", value: "28" }] },
          trend: { title: "Orders by channel", kind: "line", series, points },
          table: { title: "Tuesday by channel", columns: ["Orders"], items: [{ label: "Online", values: ["18"] }, { label: "In store", values: ["10"] }] },
        },
        summary: "Orders rose from 20 on Monday to 28 on Tuesday. Online orders accounted for 18 of Tuesday’s orders.",
      },
      {
        components: [
          { id: "root", component: "Tabs", tabs: [{ title: "Overview", child: "intro" }, { title: "Stops", child: "stops" }] },
          { id: "intro", component: "Text", text: { path: "/intro" } },
          { id: "stops", component: "List", children: { componentId: "stop", path: "/stops" } },
          { id: "stop", component: "Text", text: { path: "name" } },
        ],
        data: { intro: "Two stops this morning.", stops: [{ name: "Library" }, { name: "Market" }] },
        summary: "Visit the library and then the market.",
      },
      {
        components: [
          { id: "root", component: "Column", children: ["topic", "send"] },
          { id: "topic", component: "TextField", label: "Topic", value: { path: "/topic" } },
          { id: "send", component: "Button", variant: "primary", child: "sendLabel", action: { event: {
            name: "suggest_books", context: { topic: { path: "/topic" } },
          } } },
          { id: "sendLabel", component: "Text", text: "Suggest books" },
        ],
        data: { topic: "" },
        summary: "Enter a topic for book suggestions.",
      },
    ] satisfies A2uiComposition[],
  },
};

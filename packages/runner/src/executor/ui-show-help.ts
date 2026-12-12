import type { A2uiComposition, a2uiCompositionCatalog } from "@ownbot/contracts";

const points = [{ label: "Monday", values: [12, 8] }, { label: "Tuesday", values: [18, 10] }];
const series = ["Online", "In store"];

function chart(kind: string, when: string, data: object = { series, points }) {
  return { when, example: { template: "chart", data: { title: "Orders", kind, ...data }, summary: "Order counts by channel." } };
}

function metric(id: string, label: string, value: string) {
  return { id, component: "Stats" as const, data: { title: label, items: [{ label: "Orders", value }] } };
}

export const uiShowHelp = {
  guidance: "Use real data and a short plain-text summary. Optional width: normal (default), wide (chat column), or full (chat pane). Dense plots sample only drawn marks.",
  lifecycle: {
    guidance: "Use the latest surfaceId and revision as expectedRevision for ui_update or ui_close on a visual in this thread. Replace components or data, or patch them in order. componentUpdates sets complete components by ID or removes IDs in a composed surface. Keep all child references valid. dataUpdates uses absolute JSON Pointers, starting at /data for templates. Omit op to set, append an array of items, or remove an existing key or index. The update is atomic. Closing preserves the summary.",
    update: { surfaceId: "<surfaceId>", expectedRevision: 1, componentUpdates: [
      { op: "set", component: { id: "root", component: "List", children: { componentId: "item", path: "/items" } } },
      { op: "set", component: { id: "item", component: "Text", text: { path: "" } } },
      { op: "remove", id: "old-item" },
    ], dataUpdates: [
      { op: "append", path: "/items", value: ["New item"] }, { op: "remove", path: "/items/0" },
    ] },
    close: { surfaceId: "<surfaceId>", expectedRevision: 2 },
  },
  comparison: {
    when: "Compare options across shared criteria. People can sort, filter larger tables, and download the matching rows as CSV.",
    example: { template: "comparison", data: { title: "Opening hours", columns: ["Closes"], items: [{ label: "Library", values: ["18:00"] }] }, summary: "The library closes at 18:00." },
  },
  stats: {
    when: "Highlight a few standalone metrics.",
    example: { template: "stats", data: { title: "Orders", items: [{ label: "Today", value: "28",
      change: { value: "+8", direction: "up", tone: "good" }, trend: [18, 20, 28] }] }, summary: "Orders rose by eight today." },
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
    combo: chart("combo", "Combine bars and lines. Set axis to secondary for the right axis and use secondaryUnit to name its unit.", {
      series: [{ label: "Orders", kind: "bar" }, { label: "Conversion", kind: "line", axis: "secondary" }], secondaryUnit: "%", points,
    }),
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
    guidance: "Send a flat components array with ID root, a data object, and a plain-text summary. Reference children by ID. Use {path: '/key'} to bind data or a relative path such as 'name' within a collection item. Mix catalog and Custom blocks freely. Prefer catalog tables and charts for ordinary data and design Custom blocks when they serve the answer better.",
    layout: "Row children can set weight from 1 to 12 (relative share, default 1). Gap and padding use none, small, medium or large. Rows and grids collapse to the space available.",
    custom: "Use up to 8 Custom instances with title, inline HTML/CSS/JS (64 KiB), optional height (80–2000), and optional literal or bound JSON data. Repeat one Custom via {componentId, path} with a relative data binding for different instances. In the sandbox, window.ownbot.getData() and getValue() read the latest values. Call window.ownbot.onChange((data, value, editable) => render(data)) for initial data and updates, including ui_update, without reloading. For forms, bind value to an existing absolute path and call window.ownbot.setValue(json) with up to 8 KiB of safe JSON. A separate catalog Button must use that path in its action context to submit. The iframe uses the same Remote files in pages setting as html_render.",
    forms: "Use absolute value bindings to existing data model fields. Place controls outside repeated collections. A Button sends a new structured user message with type a2ui_action, the action name, surface ID, and resolved context. You can answer that message like any chat turn. Include only the fields the action needs. Never request credentials or payment details. Use the dedicated tools for questions that pause a run or for approvals.",
    catalog: {
      Column: "children; optional align, justify, gap, wrap and padding",
      Row: "children; optional align, justify, gap and wrap",
      Card: "child ID; optional padding",
      Grid: "columns (1–6 or auto), children (IDs or {componentId, colSpan, rowSpan}); optional gap, columnsNarrow (1 or 2), and minItemWidth for auto (small, medium or large)",
      List: "children; optional direction (vertical or horizontal)",
      Text: "text; optional variant (h1–h5, body, caption)",
      Divider: "optional axis (horizontal or vertical)",
      Image: "alt and either an HTTP(S) url or an authorized artifactId",
      Video: "Either an HTTP(S) url or an authorized video artifactId from attach_files",
      AudioPlayer: "Either an HTTP(S) url or an authorized audio artifactId from attach_files, with optional description",
      Icon: "name (info, star, calendar, chart, map, clock, check, warning, error, user, users, mail, phone, home, search, settings, money, cart, package, truck, file, folder, link, lock, bell, heart)",
      Tabs: "tabs array of {title, child}",
      Link: "label and HTTP(S) url",
      Table: "data with the comparison template shape",
      Chart: "data with the chart template shape",
      Stats: "data with the stats template shape; optional change {value, direction: up/down/flat, tone: good/bad/neutral} and trend (2–60 finite numbers) per item",
      Progress: "label and value (0–100)",
      Badge: "label",
      Itinerary: "data with the itinerary template shape",
      Alert: "tone (info, success, warning, error), text, optional title",
      Steps: "items with label, optional detail, and status (done, current, todo)",
      Collapsible: "title and child ID, optional open",
      Code: "text with preserved whitespace and optional language",
      Custom: "title and html; optional height, JSON data or data binding, and value binding",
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
        width: "wide",
        components: [
          { id: "root", component: "Column", children: ["metrics", "details", "table"] },
          { id: "metrics", component: "Grid", columns: 4, columnsNarrow: 2, children: ["today", "previous", "online", "store"] },
          metric("today", "Today", "28"), metric("previous", "Yesterday", "20"),
          metric("online", "Online", "18"), metric("store", "In store", "10"),
          { id: "details", component: "Row", wrap: false, children: ["trend", "notes"] },
          { id: "trend", component: "Chart", weight: 2, data: { path: "/trend" } },
          { id: "notes", component: "List", weight: 1, children: ["note"] },
          { id: "note", component: "Text", text: "Online accounted for 18 of Tuesday’s orders." },
          { id: "table", component: "Table", data: { path: "/table" } },
        ],
        data: {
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
  htmlRender: {
    guidance: "HTML pages and Custom blocks inherit the live chat theme. Your CSS takes precedence. In a click handler, ownbot.suggestReply(text) can fill and focus an empty composer (1–2000 characters, once per second). The person sends the draft. To replace a page in this thread, add replace: {surfaceId, expectedRevision} to html_render using its latest receipt.",
    example: { title: "Next step", summary: "You can ask for a breakdown.",
      html: `<button type="button" onclick="ownbot.suggestReply('Show the breakdown.')">Ask for a breakdown</button>` },
  },
};

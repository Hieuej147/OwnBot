import type { A2uiComposition, a2uiCompositionCatalog } from "@ownbot/contracts";
import { VISUAL_DECISION, VISUAL_PLACEMENT, VISUAL_TOOL_CHOICE } from "../tools/cli-instructions.ts";

const points = [{ label: "Monday", values: [12, 8] }, { label: "Tuesday", values: [18, 10] }];
const series = ["Online", "In store"];

function chart(kind: string, when: string, data: object = { series, points }) {
  return { when, example: { template: "chart", data: { title: "Orders", kind, ...data }, summary: "Order counts by channel." } };
}

function metric(id: string, label: string, value: string) {
  return { id, component: "Stats" as const, data: { title: label, items: [{ label: "Orders", value }] } };
}

export const uiShowHelp = {
  guidance: `${VISUAL_DECISION} ${VISUAL_TOOL_CHOICE} ${VISUAL_PLACEMENT} Include a short plain-text summary. Optional width: normal or wide (both fill the chat column), or full (chat pane).`,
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
    when: "Compare options across shared criteria. Name the row-label column with labelColumn in the person's language. People can sort, filter larger tables, and download the matching rows as CSV.",
    example: { template: "comparison", data: { title: "Opening hours", labelColumn: "Place", columns: ["Closes"], items: [{ label: "Library", values: ["18:00"] }] }, summary: "The library closes at 18:00." },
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
  flow: {
    when: "Explain a process or architecture with directed connections. Use top-down or left-to-right. Nodes have unique IDs and can include a kind or group. Edges reference node IDs and can include a label. A text version is built in.",
    example: { template: "flow", data: { title: "Request path", direction: "left-to-right",
      nodes: [{ id: "client", label: "Client" }, { id: "api", label: "API" }],
      edges: [{ from: "client", to: "api", label: "HTTPS" }] }, summary: "The client calls the API over HTTPS." },
  },
  timeline: {
    when: "Show dated or ordered events and their status with Steps. Use Itinerary for scheduled stops.",
    example: { components: [{ id: "root", component: "Steps", items: [
      { label: "Design review", time: "June 4", status: "done" },
      { label: "Pilot launch", time: "June 11", status: "current" },
    ] }], data: {}, summary: "Design review is complete. The pilot is scheduled for June 11." } satisfies A2uiComposition,
  },
  gallery: {
    when: "Show a small image carousel from authorized OwnBot image artifacts or attachments. Use each image's artifactId, alt text, caption, and an optional source link. Source links only open on click.",
    example: { components: [{ id: "root", component: "ImageGallery", data: { title: "Field photos", items: [
      { artifactId: "8e1950ad-cf10-4e2e-bdbc-c25165a7e977", alt: "Footbridge", caption: "The north trail crossing",
        source: { label: "Trail guide", url: "https://example.com/trail" } },
    ] } }], data: {}, summary: "A footbridge crosses the north trail." } satisfies A2uiComposition,
  },
  takeaway: {
    when: "Use Alert with tone info to highlight a short conclusion inside a visual.",
    example: { components: [{ id: "root", component: "Alert", tone: "info",
      title: "Key takeaway", text: "The train offers the shortest door-to-door trip." }],
      data: {}, summary: "The train is fastest." } satisfies A2uiComposition,
  },
  chartData: "Every chart includes a Data table showing the original values, even when the plot samples points.",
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
  local: {
    guidance: "Calculated display values use {call, args}. A local Button uses action: {functionCall: {call, args}} and updates the viewer's model on their device. Use literal arguments, {path} bindings, or nested value calls. Write paths are absolute. Use at most six function levels and 200 calls per surface. Local edits survive bot revisions while component IDs and their bindings stay stable.",
    actions: "setValue(path, value), toggle(path), increment(path, by, min?, max?), appendValue(path, value), removeIndex(path, index).",
    values: "add/subtract/multiply/divide/min/max/equals/greaterThan/lessThan/and/or(a, b), round(value, digits), formatNumber(value, digits?), formatCurrency(value, currency), concat(values), if(condition, then, else), not(value), length(path), sum(path, field?). Use named args and uppercase currency codes.",
    example: {
      components: [
        { id: "root", component: "Column", children: ["rate", "tip", "filter", "items"] },
        { id: "rate", component: "Slider", label: "Tip percent", value: { path: "/rate" }, max: 30 },
        { id: "tip", component: "Text", text: { call: "formatCurrency", args: { currency: "USD", value: {
          call: "divide", args: { a: { call: "multiply", args: { a: { path: "/rate" }, b: { path: "/bill" } } }, b: 100 },
        } } } },
        { id: "filter", component: "Button", child: "filter-label", action: { functionCall: {
          call: "setValue", args: { path: "/visible", value: { call: "if", args: {
            condition: { call: "equals", args: { a: { call: "length", args: { path: "/visible" } },
              b: { call: "length", args: { path: "/all" } } } },
            then: { path: "/included" }, else: { path: "/all" },
          } } },
        } } },
        { id: "filter-label", component: "Text", text: "Toggle items without service" },
        { id: "items", component: "List", children: { componentId: "item", path: "/visible" } },
        { id: "item", component: "Text", text: { path: "" } },
      ],
      data: { rate: 15, bill: 40, visible: ["Dinner"], included: ["Dinner"], all: ["Dinner", "Takeout"] },
      summary: "Calculate the tip and filter the bill items.",
    } satisfies A2uiComposition,
  },
  composition: {
    guidance: "Send a flat components array with ID root, a data object, and a plain-text summary. Reference children by ID. Use {path: '/key'} to bind data or a relative path such as 'name' within a collection item. Use Custom for a bespoke piece that needs the HTML sandbox.",
    layout: "Row children can set weight from 1 to 12 (relative share, default 1). Gap and padding use none, small, medium or large. Rows and grids collapse to the space available.",
    colors: "Set theme: {primaryColor: '#336699'} at the top level of a template or composition. Text, Icon, Badge, Button, Link, Progress and catalog accents accept color. Card accepts background. Use six-digit hex colors.",
    custom: "Use up to 8 Custom instances with title, inline HTML/CSS/JS (64 KiB), optional height (80–2000), and optional literal or bound JSON data. Repeat one Custom via {componentId, path} with a relative data binding for different instances. In the sandbox, window.ownbot.getData() and getValue() read the latest values. Call window.ownbot.onChange((data, value, editable) => render(data)) for initial data and updates, including ui_update, without reloading. For forms, bind value to an existing absolute path and call window.ownbot.setValue(json) with up to 8 KiB of safe JSON. A separate catalog Button must use that path in its action context to submit. The iframe uses the same Remote files in pages setting as html_render.",
    forms: "Use absolute value bindings to existing data model fields. Place controls outside repeated collections. A Button with action.event sends a new structured user message with type a2ui_action, the action name, surface ID, and resolved context. You can answer that message like any chat turn. Include only the fields the action needs. Never request credentials or payment details. Use the dedicated tools for questions that pause a run or for approvals.",
    catalog: {
      Column: "children; optional align, justify, gap, wrap and padding",
      Row: "children; optional align, justify, gap and wrap",
      Card: "child ID; optional padding",
      Grid: "columns (1–6 or auto), children (IDs or {componentId, colSpan, rowSpan}); optional gap, columnsNarrow (1 or 2), and minItemWidth for auto (small, medium or large)",
      List: "children; optional direction (vertical or horizontal) and pageSize",
      Text: "text; optional variant (h1–h5, body, caption)",
      Divider: "optional axis (horizontal or vertical)",
      Image: "alt and either an HTTPS file url or an authorized artifactId, such as one listed under Attachments",
      Video: "An HTTPS video file url, a supported YouTube or Vimeo embed link, or an authorized video artifactId from this thread, such as one listed under Attachments",
      Model3D: "A 3D model viewer: an HTTPS .glb (binary glTF 2.0) url or an authorized .glb artifactId from this thread (listed under Attachments), alt text, optional autoRotate, cameraControls (default true), background #RRGGBB and height small|medium|large. Draco or other compressed meshes are not supported; for custom scenes use html_render with three.js",
      AudioPlayer: "Either an HTTPS file url or an authorized audio artifactId from this thread, with optional description",
      Icon: "name (info, star, calendar, chart, map, clock, check, warning, error, user, users, mail, phone, home, search, settings, money, cart, package, truck, file, folder, link, lock, bell, heart)",
      Tabs: "tabs array of {title, child}",
      Link: "label and HTTP(S) url",
      Table: "data with the comparison template shape; optional pageSize",
      Chart: "data with the chart template shape",
      Stats: "data with the stats template shape; optional change {value, direction: up/down/flat, tone: good/bad/neutral} and trend (2–60 finite numbers) per item",
      Progress: "label and value (0–100)",
      Badge: "label",
      Itinerary: "data with the itinerary template shape",
      Flow: "data with the flow template shape",
      ImageGallery: "data with title and items containing artifactId or url, alt, caption and optional source {label, url}",
      Alert: "tone (info, success, warning, error), text, optional title",
      Steps: "ordered items with label, status (done, current, todo), and optional time and detail",
      Collapsible: "title and child ID, optional open",
      Code: "text with preserved whitespace and optional language",
      Custom: "title and html; optional height, JSON data or data binding, and value binding",
      TextField: "label, bound string value, optional variant (shortText, longText, number)",
      ChoicePicker: "bound array of selected string values, options [{label, value}], optional label, variant (mutuallyExclusive or multipleSelection), displayStyle (checkbox or chips), filterable",
      CheckBox: "label and bound boolean value",
      Slider: "bound numeric value, max, optional label and min (defaults to 0)",
      DateTimeInput: "bound string value, optional label, enableDate/enableTime and min/max; use YYYY-MM-DD, HH:MM, or YYYY-MM-DDTHH:MM, and an empty string for no value",
      FollowUpChips: "items [{label, reply}], up to three. A chip fills an empty draft for the person to edit and send.",
      Button: "Text child ID, action {event: {name, context}}, optional variant (primary, default, borderless); context maps names to literal values or {path} bindings",
      Toggle: "bound boolean value, variant (switch, pill, square, button, checkbox), size (sm, md, lg); optional label, onIcon, offIcon, color",
      SegmentedControl: "2–6 options [{value, label, icon?}], bound string value, variant (pill, underline, boxed), optional color",
      Rating: "bound numeric value (or a number with readOnly), shape (star, heart, circle, thumb); optional max (1–10, default 5), allowHalf, readOnly, color",
      RadioCards: "1–12 options [{value, label, description?, icon?, imageUrl? or artifactId?}], columns (1–4), bound string value (or string array with multiSelect); optional color",
      ColorPicker: "bound hex value; optional swatches (up to 16 hex values) and allowCustom",
      Modal: "trigger and content component IDs",
      Popover: "trigger and content component IDs",
      Tooltip: "child component ID, text, optional color",
      Accordion: "1–20 items [{title, child}], optional allowMultiple, defaultOpen (zero-based indices) and color",
      Carousel: "children, itemsPerView (1–4), optional showDots and color",
      Avatar: "name, size (sm, md, lg), shape (circle, rounded, square); optional image url or artifactId, status (online, away, busy, offline) and color",
      AvatarGroup: "up to 20 Avatar items, max visible (1–20), optional color",
      Timeline: "up to 50 items [{title, time?, text?, icon?, color?}], orientation (vertical or horizontal), optional color",
      ProgressRing: "label, value (0–100, literal, bound or computed), size (sm, md, lg or 32–320), optional thickness (1–16) and color",
      Countdown: "target (ISO datetime with timezone), format (dhms, hms, compact), optional label, finishedText and color",
      Quote: "text, optional author, source {label, url} and color",
      Callout: "text, optional title, icon and color",
      TagGroup: "up to 30 tags [{label, color?}], optional color",
      Breadcrumb: "up to 8 items [{label, url? or action?, color?}], optional color. Actions use distinct event names and the Button event shape.",
      Menu: "up to 20 items [{label, icon?, description?, url? or action?, color?}], optional color. Actions use distinct event names and the Button event shape.",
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
  patterns: {
    guidance: "Lead with the conclusion in an Alert or h3 Text, then the detail. Pick the recipe that fits the intent and adapt it to the real data. When natural next questions exist, add FollowUpChips with up to three draft replies. Use an event Button only for intentional submission or action.",
    decision: "Alert with the verdict, Table of the options, Badge on the pick, FollowUpChips.",
    howTo: "Steps for the order, a Collapsible per step for detail, Code for commands.",
    research: "Alert with the answer, Stats for key figures, Table of evidence (claim, source, date), Links to the sources.",
    status: "Stats grid, Progress, and an Alert for each problem.",
    progress: "For long work, show Steps and Progress once, then ui_update the same surface as steps finish instead of sending new messages.",
    media: "Grid of Image, Video, or AudioPlayer blocks, each with a caption Text.",
    practice: "A ChoicePicker per question and a Check answers Button; explain the results in your reply.",
    examples: [
      {
        components: [
          { id: "root", component: "Column", children: ["verdict", "options", "pick", "next"] },
          { id: "verdict", component: "Alert", tone: "success", title: "Pick the Library", text: "It is open latest and has quiet rooms." },
          { id: "options", component: "Table", data: { path: "/options" } },
          { id: "pick", component: "Badge", label: "Best for evening study: Library" },
          { id: "next", component: "FollowUpChips", items: [
            { label: "Book a quiet room", reply: "How do I book a quiet room?" },
            { label: "Sunday hours", reply: "Which one is open on Sunday?" },
          ] },
        ],
        data: { options: { title: "Study places", columns: ["Closes", "Quiet rooms"], items: [
          { label: "Library", values: ["21:00", "Yes"] }, { label: "Café", values: ["18:00", "No"] },
        ] } },
        summary: "The library closes at 21:00 and has quiet rooms, so it is the best place for evening study.",
      },
      {
        components: [
          { id: "root", component: "Column", children: ["overall", "steps"] },
          { id: "overall", component: "Progress", label: "Moving files", value: { path: "/percent" } },
          { id: "steps", component: "Steps", items: { path: "/steps" } },
        ],
        data: { percent: 50, steps: [
          { label: "Copy files", status: "done" }, { label: "Check copies", status: "current" }, { label: "Remove originals", status: "todo" },
        ] },
        summary: "Files are copied; checking the copies now.",
      },
    ] satisfies A2uiComposition[],
  },
  htmlRender: {
    guidance: "HTML pages and Custom blocks inherit the live chat theme. Your CSS takes precedence. With Remote files in pages enabled, use HTTPS fetch with CORS, HTTPS iframes and form actions, and CDN libraries such as three.js for WebGL scenes or Leaflet for maps. YouTube and Vimeo players do not play inside html_render pages; show them with a ui_show Video block. Use HTTP(S) anchors for external links. Keep credentials out of the HTML. In a click handler, ownbot.suggestReply(text) can fill and focus an empty composer (1–2000 characters, once per second). The person sends the draft. To replace a page in this thread, add replace: {surfaceId, expectedRevision} to html_render using its latest receipt.",
    example: { title: "Next step", summary: "You can ask for a breakdown.",
      html: `<button type="button" onclick="ownbot.suggestReply('Show the breakdown.')">Ask for a breakdown</button>` },
  },
};

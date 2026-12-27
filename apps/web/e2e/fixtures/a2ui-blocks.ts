import type { A2uiComposition } from "@ownbot/contracts";
import { HTML_PAGE } from "./html-page.ts";

export const DASHBOARD_PROMPT = "Show the dashboard layout fixture.";
export const CUSTOM_PROMPT = "Show the seat selection fixture.";
export const CUSTOM_ACTION_REPLY = "Seat A1 was selected.";
export const CUSTOM_REPLY_TEXT = "Which seats are accessible?";
export const UPDATE_FORM_PROMPT = "Show the editable plans fixture.";
export const PLAN_NOTE_REPLY = "The plan note was saved.";
export const IMAGE_CARD_PROMPT = "Show the mountain photo fixture.";
export const IMAGE_CARD_URL = "https://images.example/fronalpstock.svg";

export const IMAGE_CARD = {
  summary: "A mountain photo.",
  components: [
    { id: "root", component: "Column", children: ["title", "photo"] },
    { id: "title", component: "Text", variant: "h3", text: "Fronalpstock" },
    { id: "photo", component: "Image", url: IMAGE_CARD_URL, alt: "View from Fronalpstock" },
  ],
  data: {},
} satisfies A2uiComposition;

export const UPDATE_FORM = {
  summary: "Compare plans and add a note.",
  components: [
    { id: "root", component: "Column", children: ["tabs", "note", "reviewed", "save", "followups"] },
    { id: "tabs", component: "Tabs", tabs: [{ title: "Overview", child: "intro" }, { title: "Plans", child: "details" }] },
    { id: "intro", component: "Text", text: "Compare current plans." },
    { id: "details", component: "Collapsible", title: "Plan details", child: "plans" },
    { id: "plans", component: "Table", data: { path: "/plans" } },
    { id: "note", component: "TextField", label: "Note", value: { path: "/note" } },
    { id: "save", component: "Button", child: "save-label", action: { event: { name: "save_plan_note", context: { note: { path: "/note" } } } } },
    { id: "save-label", component: "Text", text: "Save plan note" },
    { id: "reviewed", component: "CheckBox", label: "Reviewed the options", value: { path: "/reviewed" } },
    { id: "followups", component: "FollowUpChips", items: [{ label: "Compare annual plans", reply: "Which annual plan fits best?" }] },
  ],
  data: { note: "", reviewed: false, plans: { title: "Plans", columns: ["Price"], items: Array.from({ length: 9 }, (_, index) => ({
    label: `Plan ${index + 1}`, values: [`$${index + 1}`],
  })) } },
} satisfies A2uiComposition;

export const DASHBOARD = {
  width: "full", summary: "Compare example plan costs and signups.",
  components: [
    { id: "root", component: "Column", children: ["metrics", "comparison"], gap: "large" },
    { id: "metrics", component: "Grid", columns: 3, columnsNarrow: 2, children: [
      { componentId: "status", rowSpan: 2 }, { componentId: "mix", colSpan: 2 }, "notes", "source",
    ] },
    { id: "status", component: "Stats", data: { title: "Signups", items: [{ label: "Today", value: "12", trend: [7, 12],
      change: { value: "+5", direction: "up", tone: "good" } }] } },
    { id: "mix", component: "Row", wrap: false, children: ["chart", "alert"] },
    { id: "chart", component: "Chart", weight: 2, data: { title: "By day", kind: "combo", secondaryUnit: "%",
      series: [{ label: "Signups", kind: "bar" }, { label: "Growth", kind: "line", axis: "secondary" }],
      points: [{ label: "Monday", values: [7, 4] }, { label: "Tuesday", values: [12, 10] }] } },
    { id: "alert", component: "Alert", weight: 1, tone: "info", text: "Example data" },
    { id: "notes", component: "Text", text: "Notes" },
    { id: "source", component: "Text", text: "Source" },
    { id: "comparison", component: "Table", data: { title: "Plans", columns: ["Price"], items: [
      { label: "Annual", values: ["$1,200"] }, { label: "Monthly", values: ["$12"] }, { label: "Trial", values: [""] },
      ...Array.from({ length: 6 }, (_, index) => ({ label: `Plan ${index + 1}`, values: [String(30 + index)] })),
    ] } },
  ],
  data: {},
} satisfies A2uiComposition;

export const CUSTOM = {
  summary: "Choose a seat and confirm it.",
  components: [
    { id: "root", component: "Column", children: ["seat", "submit"] },
    { id: "seat", component: "Custom", title: "Seat map", data: { path: "/layout" }, value: { path: "/selection" },
      html: `${HTML_PAGE.html}<button id="seat">Choose seat</button><p id="selection"></p>
      <button type="button" onclick="ownbot.suggestReply('${CUSTOM_REPLY_TEXT}')">Ask about accessible seats</button>
      <script>
        const seat = document.querySelector('#seat');
        ownbot.onChange((data, value, editable) => {
          seat.textContent = 'Choose ' + data.seat;
          seat.disabled = !editable;
          document.querySelector('#selection').textContent = value ? 'Selected ' + value.seat : 'No seat selected';
        });
        seat.onclick = () => ownbot.setValue({ seat: ownbot.getData().seat });
      </script>` },
    { id: "submit", component: "Button", child: "submit-label", action: { event: { name: "reserve_seat", context: { selection: { path: "/selection" } } } } },
    { id: "submit-label", component: "Text", text: "Confirm seat" },
  ],
  data: { layout: { seat: "A1" }, selection: null },
} satisfies A2uiComposition;

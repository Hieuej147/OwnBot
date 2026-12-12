import { JSDOM } from "jsdom";
import { act, createElement } from "react";
import { renderToStaticMarkup } from "react-dom/server";
import { EventType, type ActivitySnapshotEvent } from "@ag-ui/client";
import { foldResumeEvents } from "@ownbot/client-core";
import { expect, test, vi } from "vitest";
import {
  A2UI_ACTIVITY, A2UI_CATALOG, A2UI_PART_NAME, A2uiSurfaceSchema, ThreadSurfaceBodySchema, a2uiCompositionCatalog, type A2uiSurface,
} from "@ownbot/contracts";
import { button, mount, type } from "../bots/connectors/test-dom";
import SurfaceContent, { a2uiRenderers } from "./a2ui-content";
import { A2uiSurfacePart } from "./a2ui-surface";

test("the composition catalog and React renderers have the same keys", () => {
  expect(Object.keys(a2uiRenderers).sort()).toEqual(Object.keys(a2uiCompositionCatalog).sort());
});

test("renders artifact video and audio through the authenticated content route", () => {
  const surfaceId = crypto.randomUUID();
  const videoId = crypto.randomUUID();
  const audioId = crypto.randomUUID();
  const surface: A2uiSurface = {
    surfaceId, catalogId: A2UI_CATALOG, catalogRevision: 1, schemaVersion: "0.9.1", revision: 1,
    summary: "Recording and narration.", botName: "Scout", anchorMessageId: "display-anchor", toolCallId: "show-call",
    a2ui_operations: [
      { version: "v0.9", createSurface: { surfaceId, catalogId: A2UI_CATALOG } },
      { version: "v0.9", updateComponents: { surfaceId, components: [
        { id: "root", component: "Column", children: ["clip", "narration"] },
        { id: "clip", component: "Video", artifactId: videoId },
        { id: "narration", component: "AudioPlayer", artifactId: audioId, description: "Narration" },
      ] } },
      { version: "v0.9", updateDataModel: { surfaceId, path: "/", value: {} } },
    ],
  };
  const dom = JSDOM.fragment(renderToStaticMarkup(createElement(SurfaceContent, { surface })));
  expect(dom.querySelector("video[controls]")?.getAttribute("src")).toBe(`/api/artifacts/${videoId}/content?inline=1`);
  expect(dom.querySelector("audio[controls]")?.getAttribute("src")).toBe(`/api/artifacts/${audioId}/content?inline=1`);
});

test("replays the latest revision in one slot and renders the closed summary", async () => {
  const surfaceId = crypto.randomUUID();
  const surface: A2uiSurface = {
    surfaceId, catalogId: A2UI_CATALOG, catalogRevision: 1, schemaVersion: "0.9.1", revision: 1,
    summary: "Initial summary.", botName: "Scout", anchorMessageId: "display-anchor", toolCallId: "show-call",
    a2ui_operations: [
      { version: "v0.9", createSurface: { surfaceId, catalogId: A2UI_CATALOG } },
      { version: "v0.9", updateComponents: { surfaceId, components: [{ id: "root", component: "Text", text: { path: "/message" } }] } },
      { version: "v0.9", updateDataModel: { surfaceId, path: "/", value: { message: "Initial visual" } } },
    ],
  };
  const updated: A2uiSurface = { ...surface, revision: 2, summary: "Final summary.", mutationToolCallId: "update-call",
    a2ui_operations: [...surface.a2ui_operations, { version: "v0.9", updateDataModel: { surfaceId, path: "/message", value: "Final visual" } }],
  };
  const closed: A2uiSurface = { ...updated, revision: 3, mutationToolCallId: "close-call", closed: true,
    a2ui_operations: [{ version: "v0.9", deleteSurface: { surfaceId } }],
  };
  const replay = (...revisions: A2uiSurface[]) => foldResumeEvents(revisions.map((content): ActivitySnapshotEvent => ({
    type: EventType.ACTIVITY_SNAPSHOT, activityType: A2UI_ACTIVITY, messageId: surfaceId, content, replace: true,
  }))).content?.filter((part) => part.type === "data" && part.name === A2UI_PART_NAME);
  expect(replay(surface, updated)).toEqual([{ type: "data", name: A2UI_PART_NAME, data: updated }]);
  expect(renderToStaticMarkup(createElement(SurfaceContent, { surface: updated }))).toContain("Final visual");
  expect(replay(surface, updated, closed, updated)).toEqual([{ type: "data", name: A2UI_PART_NAME, data: closed }]);
  const view = await mount(createElement(A2uiSurfacePart, { data: closed }));
  try {
    expect(view.container.textContent).toContain("Visual closed");
    expect(view.container.textContent).toContain("Final summary.");
    expect(view.container.textContent).not.toContain("Final visual");
  } finally { view.unmount(); }
});

test("renders all form controls, sends only declared edits, and resets on a new revision", async () => {
  const surfaceId = crypto.randomUUID();
  const surface: A2uiSurface = {
    surfaceId, catalogId: A2UI_CATALOG, catalogRevision: 1, schemaVersion: "0.9.1", revision: 1,
    summary: "Plan a visit.", botName: "Scout", anchorMessageId: crypto.randomUUID(), toolCallId: crypto.randomUUID(),
    a2ui_operations: [
      { version: "v0.9", createSurface: { surfaceId, catalogId: A2UI_CATALOG } },
      { version: "v0.9", updateComponents: { surfaceId, components: [
        { id: "root", component: "Column", children: ["topic", "echo", "size", "guided", "count", "date", "send"] },
        { id: "topic", component: "TextField", label: "Topic", value: { path: "/topic" } },
        { id: "echo", component: "Text", text: { path: "/topic" } },
        { id: "size", component: "ChoicePicker", label: "Group size", displayStyle: "checkbox", value: { path: "/size" },
          options: [{ label: "Small", value: "s" }, { label: "Large", value: "l" }] },
        { id: "guided", component: "CheckBox", label: "Guided tour", value: { path: "/guided" } },
        { id: "count", component: "Slider", label: "Stops", min: 1, max: 5, value: { path: "/count" } },
        { id: "date", component: "DateTimeInput", label: "Visit date", enableDate: true, value: { path: "/date" } },
        { id: "send", component: "Button", child: "label", action: { event: { name: "plan_visit", context: {
          subject: { path: "/topic" }, size: { path: "/size" }, guided: { path: "/guided" }, count: { path: "/count" }, date: { path: "/date" },
        } } } },
        { id: "label", component: "Text", text: "Plan visit" },
      ] } },
      { version: "v0.9", updateDataModel: { surfaceId, path: "/", value: {
        topic: "Sculpture", size: ["s"], guided: true, count: 3, date: "2026-12-10", privateNote: "Omitted",
      } } },
    ],
  };
  let accept!: () => void;
  const gate = new Promise<void>((resolve) => { accept = resolve; });
  const submitAction = vi.fn(() => gate);
  const view = await mount(createElement(SurfaceContent, { surface, submitAction }));
  try {
    const topic = view.container.querySelector<HTMLInputElement>('input[type="text"]')!;
    const large = view.container.querySelector<HTMLInputElement>('input[type="radio"][value="l"]')!;
    const guided = view.container.querySelector<HTMLInputElement>('input[type="checkbox"]')!;
    const count = view.container.querySelector<HTMLInputElement>('input[type="range"]')!;
    const date = view.container.querySelector<HTMLInputElement>('input[type="date"]')!;
    const send = button(view.container, "Plan visit");
    expect(topic.value).toBe("Sculpture");
    expect(large.checked).toBe(false);
    expect(guided.checked).toBe(true);
    expect([count.min, count.max, count.value, date.value]).toEqual(["1", "5", "3", "2026-12-10"]);

    await type(topic, "Painting");
    await type(count, "4");
    await type(date, "2026-12-11");
    act(() => { large.click(); guided.click(); });
    expect(view.container.querySelector("p")?.textContent).toBe("Painting");
    act(() => { send.click(); send.click(); });
    expect(submitAction).toHaveBeenCalledExactlyOnceWith({
      actionId: "plan_visit", componentId: "send", revision: 1, idempotencyKey: expect.any(String),
      values: { subject: "Painting", size: ["l"], guided: false, count: 4, date: "2026-12-11" },
    });
    expect(send.disabled).toBe(true);
    await act(async () => { accept(); await gate; });
    await view.rerender(createElement(SurfaceContent, { surface: { ...surface, revision: 2 }, submitAction }));
    expect(view.container.querySelector<HTMLInputElement>('input[type="text"]')?.value).toBe("Sculpture");
  } finally { view.unmount(); }
});

test("renders a bound composed visual consistently from live, resumed, and stored snapshots", () => {
  const surfaceId = crypto.randomUUID();
  const surface: A2uiSurface = {
    surfaceId, catalogId: A2UI_CATALOG, catalogRevision: 1, schemaVersion: "0.9.1", revision: 1,
    summary: "Report summary.", botName: "Scout", anchorMessageId: crypto.randomUUID(), toolCallId: crypto.randomUUID(),
    a2ui_operations: [
      { version: "v0.9", createSurface: { surfaceId, catalogId: A2UI_CATALOG } },
      { version: "v0.9", updateComponents: { surfaceId, components: [
        { id: "root", component: "Column", children: ["heading", "tabs"] },
        { id: "heading", component: "Text", variant: "h2", text: { path: "/title" } },
        { id: "tabs", component: "Tabs", tabs: [{ title: "Summary", child: "section" }, { title: "Other", child: "other" }] },
        { id: "section", component: "Card", child: "content" },
        { id: "content", component: "Column", children: ["list", "stats", "progress", "link"] },
        { id: "list", component: "List", children: { path: "/notes", componentId: "note" } },
        { id: "note", component: "Text", text: { path: "label" } },
        { id: "stats", component: "Stats", data: { path: "/stats" } },
        { id: "progress", component: "Progress", label: "Complete", value: 75 },
        { id: "link", component: "Link", label: "Read report", url: "https://example.test/report" },
        { id: "other", component: "Text", text: "Another section." },
      ] } },
      { version: "v0.9", updateDataModel: { surfaceId, path: "/", value: {
        title: "Quarterly report",
        notes: [{ label: "First metric" }, { label: "<script>alert(1)</script>" }],
        stats: { title: "Orders", items: [{ label: "Total", value: "28" }] },
      } } },
    ],
  };
  const live = renderToStaticMarkup(createElement(SurfaceContent, { surface }));
  const frame: ActivitySnapshotEvent = {
    type: EventType.ACTIVITY_SNAPSHOT, activityType: A2UI_ACTIVITY, messageId: surfaceId, content: surface, replace: true,
  };
  const resumed = foldResumeEvents([frame]).content?.find((part) => part.type === "data" && part.name === A2UI_PART_NAME);
  if (resumed?.type !== "data") throw new Error("Expected a resumed A2UI part.");
  expect(renderToStaticMarkup(createElement(SurfaceContent, { surface: A2uiSurfaceSchema.parse(resumed.data) }))).toBe(live);
  const stored = ThreadSurfaceBodySchema.parse(JSON.parse(JSON.stringify(surface)));
  if (!("a2ui_operations" in stored)) throw new Error("Expected an A2UI surface.");
  expect(renderToStaticMarkup(createElement(SurfaceContent, { surface: stored }))).toBe(live);
  const dom = JSDOM.fragment(live);
  expect(dom.querySelector("h2")?.textContent).toBe("Quarterly report");
  expect(dom.querySelector('[role="tablist"]')).not.toBeNull();
  expect(dom.querySelector('[role="tab"][aria-selected="true"]')?.textContent).toBe("Summary");
  expect(dom.querySelector('[role="tabpanel"]')?.textContent).toContain("28");
  expect([...dom.querySelectorAll("ul li")].map((item) => item.textContent)).toEqual(["First metric", "<script>alert(1)</script>"]);
  expect(dom.querySelector("script")).toBeNull();
  expect(dom.querySelector("progress")?.value).toBe(75);
  expect(dom.querySelector("a")?.textContent).toBe("Read report (example.test)");

  const reversed = { ...surface, a2ui_operations: [...surface.a2ui_operations].reverse() };
  expect(renderToStaticMarkup(createElement(SurfaceContent, { surface: reversed }))).toContain(surface.summary);
});

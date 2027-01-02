import { JSDOM } from "jsdom";
import { act, createElement } from "react";
import { renderToStaticMarkup } from "react-dom/server";
import { EventType, type ActivitySnapshotEvent } from "@ag-ui/client";
import { QueryClient, QueryClientProvider } from "@tanstack/react-query";
import { foldResumeEvents, HTML_PAGE_SANDBOX, queryKeys } from "@ownbot/client-core";
import { expect, onTestFinished, test, vi } from "vitest";
import {
  A2UI_ACTIVITY, A2UI_CATALOG, A2UI_PART_NAME, A2uiSurfaceSchema, ThreadSurfaceBodySchema, a2uiCompositionCatalog, type A2uiSurface,
} from "@ownbot/contracts";
import { ChatBotProvider } from "../../lib/chat/chat-bot";
import { button, mount, settled, type } from "../bots/connectors/test-dom";
import SurfaceContent, { a2uiRenderers } from "./a2ui-content";
import { PageReplyContext } from "./page-reply";
import { A2uiSurfacePart } from "./a2ui-surface";
import DataTable, { tableCsv, tableRowOrder } from "./a2ui-table";

const modelBytes = vi.hoisted(() => ({ load: vi.fn<(id: string, signal: AbortSignal) => Promise<ArrayBuffer | undefined>>() }));
vi.mock("../../lib/chat/artifacts", async (original) => ({ ...await original<object>(), loadModelArtifact: modelBytes.load }));
vi.mock("./model3d-viewer", () => ({
  default: ({ data, alt, autoRotate, height }: { data: ArrayBuffer; alt: string; autoRotate: boolean; height: number }) =>
    createElement("div", { role: "img", "aria-label": alt, "data-bytes": data.byteLength, "data-rotate": String(autoRotate), "data-height": height }),
}));

test("sorts formatted numbers stably with blanks last in both directions", () => {
  const rows = ["$1,200", "12%", "-3.5", " ", "$12", "2", ""].map((value, index) => ({ label: String(index), values: [value] }));
  expect(tableRowOrder(rows, "", { column: 1, direction: "ascending" })).toEqual([2, 5, 1, 4, 0, 3, 6]);
  expect(tableRowOrder(rows, "", { column: 1, direction: "descending" })).toEqual([0, 1, 4, 5, 2, 3, 6]);
  expect(tableRowOrder(rows, "12", { column: 1, direction: "ascending" })).toEqual([1, 4]);
  expect(tableRowOrder(rows, "", undefined)).toEqual([0, 1, 2, 3, 4, 5, 6]);
});

test("sorts amounts written with dots or a dong sign as numbers", () => {
  const rows = ["1.200.000đ", "950.000 ₫", "1.000 VND", "₫2,000,000", "1.5"].map((value, index) => ({ label: String(index), values: [value] }));
  expect(tableRowOrder(rows, "", { column: 1, direction: "ascending" })).toEqual([4, 2, 1, 0, 3]);
});

test("exports ordered matching rows and quotes spreadsheet formulas and CSV delimiters", () => {
  expect(tableCsv(["Option", "Amount"], [{ label: "Hidden", values: ["NA"] }, { label: "Plan B", values: ["-3.5"] },
    { label: 'Plan A, "standard"', values: ["=SUM(1,2)"] }], [2, 1])).toBe(
    '"Option","Amount"\r\n"Plan A, ""standard""","\'=SUM(1,2)"\r\n"Plan B","-3.5"',
  );
  expect(tableCsv(["A", "B"], ["+cmd", "-cmd", "@ref", "\tabc", "\rabc", "\nsecond line", "  =1", "+10"].map((value) =>
    ({ label: "Row", values: [value] })), [0, 1, 2, 3, 4, 5, 6, 7])).toBe(
    ['"A","B"', '"Row","\'+cmd"', '"Row","\'-cmd"', '"Row","\'@ref"', '"Row","\'\tabc"', '"Row","\'\rabc"',
      '"Row","\nsecond line"', '"Row","\'  =1"', '"Row","+10"'].join("\r\n"),
  );
});

test("virtualizes rows while the header cycles sorting and the filter narrows the row count", async () => {
  const rows = Array.from({ length: 100 }, (_, index) => ({ label: `Plan ${index + 1}`, values: [100 - index] }));
  const view = await mount(createElement(DataTable, { title: "Plans", columns: ["Option", "Cost"], rows,
    renderRow: (index) => createElement("tr", { key: index, "data-row": index }, createElement("th", { scope: "row" }, rows[index]!.label)) }));
  try {
    const cost = button(view.container, "Cost");
    const first = () => view.container.querySelector('th[scope="row"]')?.textContent;
    expect(view.container.querySelectorAll("tr[data-row]").length).toBeLessThan(100);
    expect(first()).toBe("Plan 1");
    act(() => cost.click());
    expect(cost.parentElement?.getAttribute("aria-sort")).toBe("ascending");
    expect(first()).toBe("Plan 100");
    act(() => cost.click());
    expect(cost.parentElement?.getAttribute("aria-sort")).toBe("descending");
    expect(first()).toBe("Plan 1");
    act(() => cost.click());
    expect(cost.parentElement?.hasAttribute("aria-sort")).toBe(false);
    await type(view.container.querySelector<HTMLInputElement>('input[aria-label="Filter Plans"]')!, "Plan 100");
    expect(first()).toBe("Plan 100");
    expect(view.container.querySelector("table")?.getAttribute("aria-rowcount")).toBe("2");
  } finally { view.unmount(); }
});

test("the composition catalog and React renderers have the same keys", () => {
  expect(Object.keys(a2uiRenderers).sort()).toEqual(Object.keys(a2uiCompositionCatalog).sort());
});

function composedSurface(components: unknown[], data: object = {}, surfaceId: string = crypto.randomUUID(), theme?: { primaryColor: string }): A2uiSurface {
  return {
    surfaceId, catalogId: A2UI_CATALOG, catalogRevision: 1, schemaVersion: "0.9.1", revision: 1,
    summary: "Example visual", botName: "Scout", anchorMessageId: "display-anchor", toolCallId: "show-call",
    a2ui_operations: [
      { version: "v0.9", createSurface: { surfaceId, catalogId: A2UI_CATALOG, ...(theme ? { theme } : {}) } },
      { version: "v0.9", updateComponents: { surfaceId, components } },
      { version: "v0.9", updateDataModel: { surfaceId, path: "/", value: data } },
    ],
  };
}

test("renders themed controls and submits an edited toggle", async () => {
  const surface = composedSurface([
    { id: "root", component: "Column", children: ["toggle", "segment", "rating", "cards", "picker", "save"] },
    { id: "toggle", component: "Toggle", label: "Include extras", value: { path: "/enabled" }, variant: "switch", size: "md", color: "#334455" },
    { id: "segment", component: "SegmentedControl", value: { path: "/section" }, variant: "underline",
      options: [{ label: "Small", value: "small" }, { label: "Large", value: "large" }] },
    { id: "rating", component: "Rating", value: { path: "/rating" }, shape: "star", allowHalf: true },
    { id: "cards", component: "RadioCards", columns: 1, value: { path: "/plan" }, options: [{ label: "Plan A", value: "a" }] },
    { id: "picker", component: "ColorPicker", value: { path: "/color" }, swatches: ["#abcdef"], allowCustom: true },
    { id: "save", component: "Button", child: "label", action: { event: { name: "save", context: { enabled: { path: "/enabled" } } } } },
    { id: "label", component: "Text", text: "Save choices" },
  ], { enabled: false, section: "small", rating: 2.5, plan: "a", color: "#abcdef" }, undefined, { primaryColor: "#166494" });
  const submitAction = vi.fn(async () => {});
  const view = await mount(createElement(SurfaceContent, { surface, submitAction }));
  onTestFinished(view.unmount);
  expect(view.container.querySelector<HTMLElement>("[style*='--a2ui-primary']")?.style.getPropertyValue("--a2ui-primary")).toBe("#166494");
  expect(view.container.querySelectorAll('input[type="radio"]')).toHaveLength(3);
  const ratingParts = [...view.container.querySelectorAll<HTMLButtonElement>('[aria-label="Rating"] [role="radio"]')];
  expect(ratingParts).toHaveLength(10);
  expect(ratingParts.find((part) => part.getAttribute("aria-checked") === "true")?.getAttribute("aria-label")).toBe("2.5 / 5");
  await act(() => ratingParts.find((part) => part.getAttribute("aria-label") === "4 / 5")!.click());
  expect(view.container.querySelector("output")?.textContent).toBe("4 / 5");
  expect(view.container.querySelector('input[type="color"]')).not.toBeNull();
  const toggle = view.container.querySelector<HTMLButtonElement>('[role="switch"]')!;
  await act(() => toggle.click());
  expect(toggle.getAttribute("aria-checked")).toBe("true");
  await act(() => button(view.container, "Save choices").click());
  expect(submitAction).toHaveBeenCalledWith(expect.objectContaining({ values: { enabled: true } }));
});

test("renders overlay launchers and pages a carousel of accordion and tooltip content", async () => {
  const surface = composedSurface([
    { id: "root", component: "Column", children: ["modal", "popover", "carousel"] },
    { id: "modal", component: "Modal", trigger: "details", content: "note" },
    { id: "popover", component: "Popover", trigger: "more", content: "note" },
    { id: "carousel", component: "Carousel", children: ["accordion", "tip"], itemsPerView: 1, showDots: true },
    { id: "accordion", component: "Accordion", items: [{ title: "First section", child: "note" }], defaultOpen: [0] },
    { id: "tip", component: "Tooltip", text: "Second slide hint", child: "note" },
    { id: "details", component: "Text", text: "Open details" },
    { id: "more", component: "Text", text: "More information" },
    { id: "note", component: "Text", text: "Notes" },
  ]);
  const view = await mount(createElement(SurfaceContent, { surface }));
  onTestFinished(view.unmount);
  expect(button(view.container, "Open details")).toBeTruthy();
  expect(button(view.container, "More information")).toBeTruthy();
  expect(view.container.querySelector('button[aria-expanded="true"]')?.textContent).toContain("First section");
  await act(() => button(view.container, "Next").click());
  expect(view.container.querySelector('[role="tooltip"]')?.textContent).toBe("Second slide hint");
});

test("renders the data display components with labels, color and progress", () => {
  const avatar = { name: "Ada Lovelace", size: "sm", shape: "circle", status: "online" };
  const surface = composedSurface([
    { id: "root", component: "Column", children: ["avatar", "group", "time", "ring", "counter", "quote", "callout", "tags"] },
    { id: "avatar", component: "Avatar", ...avatar },
    { id: "group", component: "AvatarGroup", items: [avatar, { ...avatar, name: "Grace Hopper" }], max: 1 },
    { id: "time", component: "Timeline", orientation: "vertical", items: [{ title: "Started" }] },
    { id: "ring", component: "ProgressRing", label: "Delivery", value: 64, size: "md", color: "#2468ac" },
    { id: "counter", component: "Countdown", target: "2000-01-01T12:00:00Z", format: "dhms", finishedText: "Complete" },
    { id: "quote", component: "Quote", text: "An example.", author: "Ada" },
    { id: "callout", component: "Callout", text: "Headline", color: "#abcdef" },
    { id: "tags", component: "TagGroup", tags: [{ label: "Featured" }] },
  ]);
  const dom = JSDOM.fragment(renderToStaticMarkup(createElement(SurfaceContent, { surface })));
  expect(dom.querySelector('[role="img"][aria-label="Ada Lovelace, online"]')?.textContent).toBe("AL");
  expect(dom.querySelector('[aria-label="1 more people"]')).not.toBeNull();
  expect(dom.querySelector('[role="progressbar"]')?.getAttribute("aria-valuenow")).toBe("64");
  expect(dom.querySelector("circle[stroke='#2468ac']")).not.toBeNull();
  expect(dom.querySelector('[role="timer"]')?.textContent).toBe("Complete");
  expect(dom.querySelector("blockquote")?.textContent).toBe("An example.");
  expect(dom.querySelector("aside")?.textContent).toBe("Headline");
  expect(dom.querySelector('[aria-label="Tags"]')?.textContent).toBe("Featured");
  expect(dom.textContent).toContain("Started");
});

test("renders navigation links and events with client-side page controls", async () => {
  const surface = composedSurface([
    { id: "root", component: "List", pageSize: 2, children: ["crumbs", "menu", "table"] },
    { id: "crumbs", component: "Breadcrumb", items: [{ label: "Home", url: "https://example.test" }, { label: "Account" }] },
    { id: "menu", component: "Menu", items: [{ label: "Show detail", action: { event: { name: "details" } } }] },
    { id: "table", component: "Table", pageSize: 1, data: { title: "Plans", columns: ["Cost"],
      items: [{ label: "Plan A", values: ["1"] }, { label: "Plan B", values: ["2"] }] } },
  ]);
  const submitAction = vi.fn(async () => {});
  const view = await mount(createElement(SurfaceContent, { surface, submitAction }));
  onTestFinished(view.unmount);
  expect(view.container.querySelector('[aria-label="Breadcrumb"] a')?.getAttribute("rel")).toBe("noopener noreferrer");
  await act(() => button(view.container, "Show detail").click());
  expect(submitAction).toHaveBeenCalledWith(expect.objectContaining({ componentId: "menu", actionId: "details" }));
  await act(() => button(view.container, "Next").click());
  expect(view.container.textContent).toContain("Plan A");
  const next = [...view.container.querySelectorAll("button")].find((item) => item.textContent === "Next" && !item.disabled)!;
  await act(() => next.click());
  expect(view.container.textContent).toContain("Plan B");
});

test("renders a directed flow and a readable text version", () => {
  const surface = composedSurface([{ id: "root", component: "Flow", data: {
    title: "Request path", nodes: [{ id: "client", label: "Client" }, { id: "api", label: "API", group: "Host" }],
    edges: [{ from: "client", to: "api", label: "HTTPS" }],
  } }]);
  const { document } = new JSDOM(renderToStaticMarkup(createElement(SurfaceContent, { surface }))).window;
  expect(document.querySelector('svg path')?.getAttribute("d")).toMatch(/^M .* C /);
  expect(document.querySelector("details")?.textContent).toContain("Client → API (HTTPS)");
  expect(document.querySelector("details")?.textContent).toContain("API · Host");
});

test("relayouts a flow at the measured width and shows a legend only for long labels", async () => {
  const long = "Return the saved record to the client application";
  const surface = composedSurface([{ id: "root", component: "Flow", data: {
    title: "Request path", direction: "left-to-right",
    nodes: [{ id: "client", label: "Client" }, { id: "api", label: "API" }],
    edges: [{ from: "client", to: "api", label: "Truy vấn dữ liệu" }, { from: "api", to: "client", label: long }],
  } }]);
  let resize!: (width: number) => void;
  const disconnect = vi.fn();
  vi.stubGlobal("ResizeObserver", class {
    constructor(callback: ResizeObserverCallback) {
      resize = (width) => callback([{ contentRect: { width } } as ResizeObserverEntry], this as unknown as ResizeObserver);
    }
    observe() {}
    disconnect = disconnect;
  });
  onTestFinished(() => { vi.unstubAllGlobals(); });
  const view = await mount(createElement(SurfaceContent, { surface }));
  try {
    const region = view.container.querySelector<HTMLElement>('[role="region"][aria-label="Request path"]')!;
    const canvas = region.firstElementChild as HTMLElement;
    act(() => resize(300));
    expect(region.classList.contains("overflow-x-auto")).toBe(false);
    expect(parseFloat(canvas.style.width)).toBeLessThanOrEqual(300);
    expect(canvas.textContent).toContain("Truy vấn\ndữ liệu");
    expect([...region.parentElement!.querySelectorAll(":scope > ul > li")].map((item) => item.textContent)).toEqual([`1. ${long}`]);
    expect(region.parentElement?.querySelector("details")?.textContent).toContain(`API → Client (${long})`);
    act(() => resize(150));
    expect(region.classList.contains("overflow-x-auto")).toBe(true);
    act(() => resize(1000));
    expect(region.classList.contains("overflow-x-auto")).toBe(false);
    expect(parseFloat(canvas.style.width)).toBeGreaterThan(parseFloat(canvas.style.height));
  } finally { view.unmount(); }
  expect(disconnect).toHaveBeenCalledOnce();
});

test("shows gallery captions and sources for attached and resolved images", async () => {
  const ids = [crypto.randomUUID(), crypto.randomUUID()];
  const source = { label: "Trail guide", url: "https://example.test/trail" };
  const url = "https://media.example/bridge.png";
  const surface = composedSurface([{ id: "root", component: "ImageGallery", data: {
    title: "Trail", items: [
      { artifactId: ids[0], alt: "Bridge 1", caption: "Stop 1", source },
      { url, alt: "Bridge 2", caption: "Stop 2" },
    ],
  } }]);
  surface.resolvedMedia = [{ artifactId: ids[1]!, kind: "image", url }];
  const view = await mount(createElement(SurfaceContent, { surface }));
  try {
    expect(view.container.querySelector("img")?.getAttribute("src")).toBe(`/api/artifacts/${ids[0]}/content?inline=1`);
    expect(view.container.querySelector("figcaption")?.textContent).toBe("Stop 1");
    expect(view.container.querySelector("figure a")?.getAttribute("href")).toBe(source.url);
    act(() => view.container.querySelector<HTMLButtonElement>('[aria-label="Next image"]')!.click());
    expect(view.container.querySelector("img")?.getAttribute("src")).toBe(`/api/artifacts/${ids[1]}/content?inline=1`);
    expect(view.container.querySelector("figcaption")?.textContent).toBe("Stop 2");
    expect(view.container.querySelector("figure a")?.getAttribute("href")).toBe(url);
  } finally { view.unmount(); }
});

test("renders accessible block status and copies the original code text", async () => {
  const code = "  <example>\n";
  const surface = composedSurface([
    { id: "root", component: "Column", children: ["warning", "steps", "details"] },
    { id: "warning", component: "Alert", tone: "warning", text: "Allow more time." },
    { id: "steps", component: "Steps", items: [{ label: "Review", time: "June 4", status: "current" }] },
    { id: "details", component: "Collapsible", title: "Example", child: "code" },
    { id: "code", component: "Code", text: code, language: "html" },
  ]);
  const clipboard = Object.getOwnPropertyDescriptor(navigator, "clipboard");
  const writeText = vi.fn(async () => {});
  Object.defineProperty(navigator, "clipboard", { configurable: true, value: { writeText } });
  const view = await mount(createElement(SurfaceContent, { surface }));
  try {
    expect(view.container.querySelector(".sr-only")?.textContent).toContain("Warning");
    expect(view.container.querySelector('[aria-current="step"]')?.textContent).toContain("Review");
    expect(view.container.querySelector('[aria-current="step"]')?.textContent).toContain("June 4");
    expect(view.container.querySelector("details")?.open).toBe(false);
    act(() => view.container.querySelector("summary")!.click());
    expect(view.container.querySelector("details")?.open).toBe(true);
    // The last newline would draw an empty line; the copy below keeps it.
    expect(view.container.querySelector("code")?.textContent).toBe("  <example>");
    expect(view.container.querySelector("example")).toBeNull();
    await settled(() => button(view.container, "Copy code").click());
    expect(writeText).toHaveBeenCalledExactlyOnceWith(code);
    expect([...view.container.querySelectorAll('[role="status"]')].map((status) => status.textContent)).toContain("Code copied.");
  } finally {
    view.unmount();
    if (clipboard) Object.defineProperty(navigator, "clipboard", clipboard);
    else Reflect.deleteProperty(navigator, "clipboard");
  }
});

test("keeps the normal width, Row sizing, and Card padding for stored surfaces", async () => {
  const surface = composedSurface([
    { id: "root", component: "Row", children: ["card", "other"] },
    { id: "card", component: "Card", child: "text" },
    { id: "text", component: "Text", text: "Card text" },
    { id: "other", component: "Text", text: "Next to the card" },
  ]);
  const stored = A2uiSurfaceSchema.parse(JSON.parse(JSON.stringify(surface)));
  const dom = JSDOM.fragment(renderToStaticMarkup(createElement(SurfaceContent, { surface: stored })));
  expect(dom.querySelectorAll('[class~="flex-[1_1_12rem]"]')).toHaveLength(2);
  expect(dom.querySelector('[class~="bg-card"]')?.classList.contains("p-3")).toBe(true);
  const view = await mount(createElement(A2uiSurfacePart, { data: stored }));
  try {
    const visual = view.container.querySelector("section")!;
    expect(visual.dataset.width).toBe("normal");
    expect(visual.classList.contains("a2ui-visual")).toBe(true);
  } finally { view.unmount(); }
});

test("keeps Custom inside the viewer and delivers bound data updates without reloading", async () => {
  const botId = crypto.randomUUID();
  const client = new QueryClient();
  client.setQueryData(queryKeys.bots, [{ id: botId, remoteFilesInPages: false }]);
  vi.stubGlobal("getComputedStyle", window.getComputedStyle.bind(window));
  vi.stubGlobal("MutationObserver", window.MutationObserver);
  const frames: FrameRequestCallback[] = [];
  vi.stubGlobal("requestAnimationFrame", (callback: FrameRequestCallback) => frames.push(callback));
  vi.stubGlobal("cancelAnimationFrame", () => {});
  const drawFrame = () => frames.splice(0).forEach((callback) => callback(0));
  let setNear!: (visible: boolean) => void;
  vi.stubGlobal("IntersectionObserver", class {
    constructor(callback: (entries: Array<{ isIntersecting: boolean }>) => void) {
      setNear = (isIntersecting) => callback([{ isIntersecting }]);
    }
    observe() {}
    disconnect() {}
  });
  const boilerplate = composedSurface([
    { id: "root", component: "Column", children: ["custom", "send"] },
    { id: "custom", component: "Custom", title: "Seat map", html: "<script>window.example = true</script>",
      height: 180, data: { path: "/layout" }, value: { path: "/seat" } },
    { id: "send", component: "Button", child: "text", action: { event: { name: "reserve", context: { seat: { path: "/seat" } } } } },
    { id: "text", component: "Text", text: "Confirm seat" },
  ], { layout: { row: 1 }, seat: null });
  const updated = { ...boilerplate, revision: 2, a2ui_operations: [...boilerplate.a2ui_operations, {
    version: "v0.9", updateDataModel: { surfaceId: boilerplate.surfaceId, path: "/layout/row", value: 2 },
  }] };
  const submitAction = vi.fn(async () => {});
  const content = (surface: A2uiSurface) => createElement(QueryClientProvider, { client },
    createElement(ChatBotProvider, { botId, children: createElement(SurfaceContent, { surface, submitAction }) }));
  const view = await mount(content(boilerplate));
  try {
    expect(view.container.querySelector("iframe, script")).toBeNull();
    await settled(() => setNear(true));
    const frame = view.container.querySelector("iframe")!;
    expect(frame.getAttribute("src")).toBe("/html-page-viewer.html#light");
    expect(frame.getAttribute("sandbox")).toBe(HTML_PAGE_SANDBOX);
    expect(frame.getAttribute("srcdoc")).toBeNull();
    const post = vi.spyOn(frame.contentWindow!, "postMessage");
    await settled(() => frame.dispatchEvent(new window.Event("load")));
    const document = post.mock.lastCall![0];
    expect(document.html).toContain("img-src data: blob:;");
    expect(document.html).toContain("connect-src 'none'");
    const port = { postMessage: vi.fn(), close: vi.fn(), onmessage: undefined as ((event: { data: string }) => void) | undefined };
    const connect = (source: Window) => window.dispatchEvent(new window.MessageEvent("message", {
      source, origin: "null", data: { type: "custom-port", key: document.bridgeKey }, ports: [port as unknown as MessagePort],
    }));
    await settled(() => connect(window));
    expect(port.postMessage).not.toHaveBeenCalled();
    await settled(() => connect(frame.contentWindow!));
    expect(JSON.parse(port.postMessage.mock.lastCall![0])).toEqual({ data: { row: 1 }, value: null, editable: true });
    const sent = port.postMessage.mock.calls.length;
    await settled(() => {
      for (const id of ["B1", "B2", "A1"]) port.onmessage?.({ data: JSON.stringify({ id }) });
      expect(frames).toHaveLength(1);
      drawFrame();
    });
    expect(port.postMessage).toHaveBeenCalledTimes(sent + 1);
    expect(submitAction).not.toHaveBeenCalled();
    await settled(() => { port.onmessage?.({ data: JSON.stringify("é".repeat(5000)) }); drawFrame(); });
    expect(JSON.parse(port.postMessage.mock.lastCall![0]).value).toEqual({ id: "A1" });
    await view.rerender(content(updated));
    expect(view.container.querySelector("iframe")).toBe(frame);
    expect(post).toHaveBeenCalledOnce();
    expect(JSON.parse(port.postMessage.mock.lastCall![0])).toEqual({ data: { row: 2 }, value: { id: "A1" }, editable: true });
    await settled(() => button(view.container, "Confirm seat").click());
    expect(submitAction).toHaveBeenCalledExactlyOnceWith(expect.objectContaining({ revision: 2, values: { seat: { id: "A1" } } }));
    expect(JSON.parse(port.postMessage.mock.lastCall![0])).toEqual({ data: { row: 2 }, value: { id: "A1" }, editable: true });
  } finally {
    view.unmount();
    client.clear();
    vi.unstubAllGlobals();
  }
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

test("a standalone Image fills the card and opens larger in a dialog", async () => {
  const surfaceId = crypto.randomUUID();
  const artifactId = crypto.randomUUID();
  const url = "https://images.example/peak.jpg";
  const surface: A2uiSurface = {
    surfaceId, catalogId: A2UI_CATALOG, catalogRevision: 1, schemaVersion: "0.9.1", revision: 1,
    summary: "A mountain view.", botName: "Scout", anchorMessageId: "display-anchor", toolCallId: "show-call",
    resolvedMedia: [{ kind: "image", url, artifactId }],
    a2ui_operations: [
      { version: "v0.9", createSurface: { surfaceId, catalogId: A2UI_CATALOG } },
      { version: "v0.9", updateComponents: { surfaceId, components: [
        { id: "root", component: "Column", children: ["peak"] },
        { id: "peak", component: "Image", url, alt: "Núi Fronalpstock" },
      ] } },
      { version: "v0.9", updateDataModel: { surfaceId, path: "/", value: {} } },
    ],
  };
  // jsdom draws no frames; the Base UI dialog waits for one.
  vi.stubGlobal("requestAnimationFrame", (run: FrameRequestCallback) => setTimeout(() => run(0), 0));
  vi.stubGlobal("cancelAnimationFrame", (id: number) => clearTimeout(id));
  onTestFinished(() => { vi.unstubAllGlobals(); });
  const mounted = await mount(createElement(SurfaceContent, { surface }));
  try {
    const shown = mounted.container.querySelector<HTMLImageElement>("img[alt='Núi Fronalpstock']")!;
    // Was a 192 px thumbnail: a picture the bot shows on its own takes the card's width.
    expect(shown.className).toContain("w-full");
    expect(shown.className).not.toContain("max-h-48");
    await act(async () => button(mounted.container, "View larger: Núi Fronalpstock").click());
    const large = document.querySelector<HTMLImageElement>("[role='dialog'] img");
    expect(large?.getAttribute("src")).toBe(`/api/artifacts/${artifactId}/content?inline=1`);
    expect(large?.getAttribute("referrerpolicy")).toBe("no-referrer");
  } finally { mounted.unmount(); }
});

test("unresolved media uses skeletons in a preview and source links on a committed surface", () => {
  const url = "https://media.example/sample";
  const surface = composedSurface([
    { id: "root", component: "Column", children: ["image", "video", "audio", "gallery"] },
    { id: "image", component: "Image", url, alt: "Peak" },
    { id: "video", component: "Video", url },
    { id: "audio", component: "AudioPlayer", url, description: "Narration" },
    { id: "gallery", component: "ImageGallery", data: { title: "Photos", items: [{ url, alt: "A bridge", caption: "First stop" }] } },
  ]);
  const committed = JSDOM.fragment(renderToStaticMarkup(createElement(SurfaceContent, { surface })));
  expect(committed.querySelectorAll("img, video, audio, iframe")).toHaveLength(0);
  expect(committed.querySelectorAll(`a[href="${url}"]`)).toHaveLength(4);
  expect(committed.textContent?.match(/Could not load this media/g)).toHaveLength(4);
  expect(committed.textContent).toContain("A bridge");
  expect(committed.textContent).toContain("Narration");

  const { anchorMessageId: _anchor, toolCallId: _tool, ...preview } = surface;
  const partial = JSDOM.fragment(renderToStaticMarkup(createElement(SurfaceContent, { surface: preview })));
  expect(partial.querySelectorAll('[aria-label="Loading media"]')).toHaveLength(4);
  expect(partial.querySelectorAll("img, video, audio, iframe")).toHaveLength(0);
  expect(partial.textContent).not.toContain("Could not load this media");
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

test("updates a computed visual on range input and local Button clicks without requests", async () => {
  const components = [
    { id: "root", component: "Column", children: ["rate", "total", "toggle", "items"] },
    { id: "rate", component: "Slider", label: "Percent", value: { path: "/rate" }, max: 30 },
    { id: "total", component: "Text", text: { call: "concat", args: { values: ["Total: ", {
      call: "multiply", args: { a: { path: "/rate" }, b: 2 },
    }] } } },
    { id: "toggle", component: "Button", child: "label", action: { functionCall: {
      call: "setValue", args: { path: "/visible", value: { path: "/all" } },
    } } },
    { id: "label", component: "Text", text: "Show all" },
    { id: "items", component: "List", children: { componentId: "item", path: "/visible" } },
    { id: "item", component: "Text", text: { path: "" } },
  ];
  const data = { rate: 10, visible: ["First item"], all: ["First item", "Second item"] };
  const initial = composedSurface(components, data);
  const fetch = vi.fn(async () => new Response(null, { status: 204 }));
  const submitAction = vi.fn(async () => {});
  const view = await mount(createElement(SurfaceContent, { surface: initial, submitAction }));
  vi.stubGlobal("fetch", fetch);
  try {
    const contents = () => view.container.textContent;
    expect(contents()).toContain("Total: 20");
    await type(view.container.querySelector<HTMLInputElement>('input[type="range"]')!, "13");
    expect(contents()).toContain("Total: 26");

    await view.rerender(createElement(SurfaceContent, { surface: composedSurface(components, data, initial.surfaceId), submitAction }));
    expect(contents()).toContain("Total: 26");
    expect(contents()).not.toContain("Second item");
    act(() => button(view.container, "Show all").click());
    expect(contents()).toContain("Second item");
    expect(submitAction).not.toHaveBeenCalled();
    expect(fetch).not.toHaveBeenCalled();

    const revised = { ...composedSurface(components, { ...data, rate: 5 }, initial.surfaceId), revision: 2 };
    await view.rerender(createElement(SurfaceContent, { surface: revised }));
    expect(contents()).toContain("Total: 26");
    expect(contents()).toContain("Second item");
    expect(fetch).not.toHaveBeenCalled();
  } finally {
    view.unmount();
    vi.unstubAllGlobals();
  }
});

test("keeps compatible unsent edits when the same component receives new data", async () => {
  const components = [
    { id: "root", component: "Column", children: ["topic", "limit", "choice", "moved"] },
    { id: "topic", component: "TextField", label: "Topic", value: { path: "/topic" } },
    { id: "limit", component: "TextField", label: "Limit", value: { path: "/limit" } },
    { id: "choice", component: "ChoicePicker", label: "Group", value: { path: "/choice" },
      options: [{ label: "Small", value: "s" }, { label: "Large", value: "l" }] },
    { id: "moved", component: "TextField", label: "Moved", value: { path: "/original" } },
  ];
  const data = { topic: "Bot topic", limit: "2", choice: ["s"], original: "Original", other: "Other" };
  const surface = composedSurface(components, data);
  const submitAction = vi.fn(async () => {});
  const view = await mount(createElement(SurfaceContent, { surface, submitAction }));
  const field = (label: string) => [...view.container.querySelectorAll("label")]
    .find((entry) => entry.textContent === label)!.querySelector("input")!;
  const update = (revision: number, nextComponents: unknown[], nextData: object) => view.rerender(createElement(SurfaceContent, {
    surface: { ...composedSurface(nextComponents, nextData, surface.surfaceId), revision }, submitAction,
  }));
  try {
    await type(field("Topic"), "Unsent topic");
    await type(field("Limit"), "Unsent limit");
    await type(field("Moved"), "Unsent moved field");
    act(() => field("Large").click());
    await update(2, [components[0], components[1], components[2],
      { ...components[3], options: [{ label: "Small", value: "s" }] },
      { ...components[4], value: { path: "/other" } },
    ], { ...data, limit: "3" });
    expect(field("Topic").value).toBe("Unsent topic");
    expect(field("Limit").value).toBe("Unsent limit");
    expect(field("Small").checked).toBe(true);
    expect(field("Moved").value).toBe("Other");
    await update(3, components, data);
    expect(field("Topic").value).toBe("Unsent topic");
    expect(field("Limit").value).toBe("Unsent limit");
    expect(field("Small").checked).toBe(true);
    expect(field("Moved").value).toBe("Original");
  } finally { view.unmount(); }
});

test("a sent value stays on screen until the bot updates the visual", async () => {
  const surface = composedSurface([
    { id: "root", component: "Column", children: ["topic", "note", "send"] },
    { id: "topic", component: "TextField", label: "Topic", value: { path: "/topic" } },
    { id: "note", component: "TextField", label: "Note", value: { path: "/note" } },
    { id: "send", component: "Button", child: "text", action: { event: { name: "save", context: { topic: { path: "/topic" }, note: { path: "/note" } } } } },
    { id: "text", component: "Text", text: "Save" },
  ], { topic: "", note: "" });
  const submitAction = vi.fn(async () => {});
  const view = await mount(createElement(SurfaceContent, { surface, submitAction }));
  const field = (label: string) => [...view.container.querySelectorAll("label")]
    .find((entry) => entry.textContent === label)!.querySelector("input")!;
  try {
    await type(field("Topic"), "Sent topic");
    await type(field("Note"), "Sent note");
    await settled(() => button(view.container, "Save").click());
    expect(field("Topic").value).toBe("Sent topic");
    await type(field("Note"), "Typed after sending");
    await view.rerender(createElement(SurfaceContent, { surface: { ...surface, revision: 2 }, submitAction }));
    expect(field("Topic").value).toBe("");
    expect(field("Note").value).toBe("Typed after sending");
  } finally { view.unmount(); }
});

test("keeps the selected tab, sort, filter, and open section as components move among siblings", async () => {
  vi.stubGlobal("requestAnimationFrame", (callback: FrameRequestCallback) => { queueMicrotask(() => callback(0)); return 0; });
  vi.stubGlobal("cancelAnimationFrame", () => {});
  vi.stubGlobal("MutationObserver", window.MutationObserver);
  const tabs = [{ title: "Overview", child: "overview" }, { title: "Details", child: "details" }];
  const blocks = [
    { id: "overview", component: "Text", text: "Overview" },
    { id: "details", component: "Collapsible", title: "Plans", child: "table" },
    { id: "table", component: "Table", data: { path: "/plans" } },
  ];
  const data = { plans: { title: "Plans", columns: ["Cost"], items: Array.from({ length: 9 }, (_, index) => ({
    label: `Plan ${index + 1}`, values: [String(index + 1)],
  })) } };
  const surface = composedSurface([
    { id: "root", component: "Column", children: ["tabs"] },
    { id: "tabs", component: "Tabs", tabs },
    ...blocks,
  ], data);
  const view = await mount(createElement(SurfaceContent, { surface }));
  try {
    await settled(() => button(view.container, "Details").click());
    await settled(() => view.container.querySelector("summary")!.click());
    act(() => button(view.container, "Cost").click());
    const filter = () => view.container.querySelector<HTMLInputElement>('input[aria-label="Filter Plans"]')!;
    await type(filter(), "Plan 2");
    const updated = { ...composedSurface([
      { id: "root", component: "Column", children: ["notice", "tabs"] },
      { id: "notice", component: "Text", text: "New plans" },
      { id: "tabs", component: "Tabs", tabs: [...tabs].reverse() },
      ...blocks,
    ], data, surface.surfaceId), revision: 2 };
    await view.rerender(createElement(SurfaceContent, { surface: updated }));
    expect(view.container.textContent).toContain("New plans");
    expect(button(view.container, "Details").getAttribute("aria-selected")).toBe("true");
    expect(view.container.querySelector("details")?.open).toBe(true);
    expect(button(view.container, "Cost").parentElement?.getAttribute("aria-sort")).toBe("ascending");
    expect(filter().value).toBe("Plan 2");
  } finally {
    view.unmount();
    vi.unstubAllGlobals();
  }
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

test("a comparison shows the bot's row-label header, and a blank one keeps a named sort button", () => {
  const table = (data: object) => renderToStaticMarkup(createElement(a2uiRenderers.Table, { component: { data } } as never));
  const rows = { title: "Ngân sách", columns: ["Dự trù"], items: [{ label: "Ăn trưa", values: ["220.000đ"] }] };
  const named = table({ ...rows, labelColumn: "Hạng mục" });
  expect(named).toContain(">Hạng mục<");
  expect(named).not.toContain("Option");
  expect(table(rows)).toContain('aria-label="Sort by row name"');
});

test("a wide visual takes its width from the stylesheet, so it breaks out of the column evenly", async () => {
  // A w-full utility outranks the component layer: the wide width was lost while its negative margins stayed.
  const view = await mount(createElement(A2uiSurfacePart, { data: { ...composedSurface([{ id: "root", component: "Text", text: "Wide" }]), width: "full" } }));
  try {
    const visual = view.container.querySelector("section")!;
    expect(visual.dataset.width).toBe("full");
    expect(visual.classList.contains("w-full")).toBe(false);
  } finally { view.unmount(); }
});

test("shows a visual title and summary for invalid operations", () => {
  const surface = composedSurface([]);
  const dom = JSDOM.fragment(renderToStaticMarkup(createElement(SurfaceContent, { surface, fallbackTitle: "Plan details" })));
  expect(dom.textContent).toContain("Plan details");
  expect(dom.textContent).toContain("Example visual");
  expect(dom.textContent).toContain("Could not show this visual");
});

test("follow-up chips use the draft path without calling a surface action", async () => {
  const surface = composedSurface([{ id: "root", component: "FollowUpChips", items: [{ label: "Compare again", reply: "Compare the annual plans." }] }]);
  const suggest = vi.fn();
  const submitAction = vi.fn(async () => {});
  const view = await mount(createElement(PageReplyContext.Provider, { value: { current: suggest } },
    createElement(SurfaceContent, { surface, submitAction })));
  try {
    act(() => button(view.container, "Compare again").click());
    expect(suggest).toHaveBeenCalledExactlyOnceWith("Compare the annual plans.");
    expect(submitAction).not.toHaveBeenCalled();
  } finally { view.unmount(); }
});

test("restores local checklist checks in the same thread and scopes them to the component ID", async () => {
  const storage = new Map<string, string>();
  vi.stubGlobal("localStorage", { getItem: (key: string) => storage.get(key) ?? null, setItem: (key: string, value: string) => storage.set(key, value) });
  const surfaceId = crypto.randomUUID();
  const props = (id: string, threadId = "thread", revision = 1) => ({
    viewer: "viewer", threadId, surface: { ...composedSurface([
      { id: "root", component: "Column", children: [id] },
      { id, component: "CheckBox", label: "Reviewed", value: { path: "/checked" } },
    ], { checked: false }, surfaceId), revision },
  });
  const checkbox = (container: HTMLElement) => container.querySelector<HTMLInputElement>('input[type="checkbox"]')!;
  const first = await mount(createElement(SurfaceContent, props("review")));
  try {
    act(() => checkbox(first.container).click());
    expect(checkbox(first.container).checked).toBe(true);
  } finally { first.unmount(); }
  const reopened = await mount(createElement(SurfaceContent, props("review")));
  try {
    expect(checkbox(reopened.container).checked).toBe(true);
    await reopened.rerender(createElement(SurfaceContent, props("new-review", "thread", 2)));
    expect(checkbox(reopened.container).checked).toBe(false);
    await reopened.rerender(createElement(SurfaceContent, props("review", "other-thread", 3)));
    expect(checkbox(reopened.container).checked).toBe(false);
  } finally {
    reopened.unmount();
    vi.unstubAllGlobals();
  }
});

test("loads a 3D model artifact into the lazy viewer and falls back when it is not a model", async () => {
  const artifactId = crypto.randomUUID();
  const model = { id: "root", component: "Model3D", alt: "Sample chair", artifactId, autoRotate: true, height: "small" };
  modelBytes.load.mockResolvedValueOnce(new ArrayBuffer(12));
  const view = await mount(createElement(SurfaceContent, { surface: composedSurface([model]) }));
  onTestFinished(view.unmount);
  await vi.waitFor(() => expect(view.container.querySelector('[role="img"][aria-label="Sample chair"]')).not.toBeNull());
  const viewer = view.container.querySelector('[role="img"]')!;
  expect([viewer.getAttribute("data-bytes"), viewer.getAttribute("data-rotate"), viewer.getAttribute("data-height")]).toEqual(["12", "true", "192"]);
  expect(modelBytes.load).toHaveBeenCalledWith(artifactId, expect.any(AbortSignal));

  modelBytes.load.mockResolvedValueOnce(undefined);
  const missing = await mount(createElement(SurfaceContent, { surface: composedSurface([{ ...model, artifactId: crypto.randomUUID() }]) }));
  onTestFinished(missing.unmount);
  await vi.waitFor(() => expect(missing.container.textContent).toContain("Could not load this media"));
  expect(missing.container.textContent).toContain("Sample chair");
});

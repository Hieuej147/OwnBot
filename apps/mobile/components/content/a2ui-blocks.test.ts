import { isValidElement, type ReactElement } from "react";
import { expect, test, vi } from "vitest";
import type { A2uiMediaResolution } from "@ownbot/contracts";
import { ArtifactImage, CatalogBlock, ImageGallery, Media, MediaPlaceholder } from "./a2ui-blocks";
import { Disclosure, WebLink } from "./primitives";

const state = vi.hoisted(() => ({ index: 0, width: undefined as number | undefined }));
const media = vi.hoisted(() => ({ resolutions: [] as A2uiMediaResolution[], preview: false }));
vi.mock("./visual-scope", () => ({ useVisualMedia: () => media }));
vi.mock("react", async (load) => ({
  ...await load<typeof import("react")>(),
  useState: (initial?: number) => initial === undefined
    ? [state.width, (width: number) => { state.width = width; }]
    : [state.index, (index: number) => { state.index = index; }],
}));
vi.mock("react-native", () => ({ Image: "Image", ScrollView: "ScrollView", Text: "Text", View: "View" }));
vi.mock("react-native-svg", () => ({ default: "Svg", Path: "Path" }));
vi.mock("../../lib/appearance/theme", () => ({ useTheme: () => ({ secondary: "theme ink" }) }));
vi.mock("../../lib/session/session", () => ({}));
vi.mock("../shared/button", () => ({ Button: "Button" }));
vi.mock("../shared/icon", () => ({ Icon: "Icon" }));
vi.mock("./a2ui-chart", () => ({}));
vi.mock("./data-table", () => ({}));
vi.mock("./primitives", () => ({ Disclosure: () => null, WebLink: () => null }));

function elements(value: unknown): ReactElement<Record<string, unknown>>[] {
  if (Array.isArray(value)) return value.flatMap(elements);
  if (!isValidElement<Record<string, unknown>>(value)) return [];
  return [value, ...elements(value.props.children)];
}

test("renders flow edges with theme color and a text version of the connections", () => {
  const view = CatalogBlock({ block: { template: "flow", data: {
    title: "Request path", nodes: [{ id: "a", label: "Client" }, { id: "b", label: "API" }],
    edges: [{ from: "a", to: "b", label: "HTTPS" }],
  } } });
  const body = view.props.children[1];
  const rendered = body.type(body.props);
  const edge = elements(rendered).find((element) => element.type === "Path");
  expect(edge?.props).toMatchObject({ d: expect.stringMatching(/^M .* C /), stroke: "theme ink" });
  const description = elements(rendered).find((element) => element.type === Disclosure);
  expect(description?.props.label).toBe("Diagram as text");
  const diagram = elements(rendered).find((element) => element.props.accessibilityRole === "image");
  expect(diagram?.props.accessibilityLabel).toContain("Client to API, HTTPS");
  expect(JSON.stringify(description?.props.children)).toContain("HTTPS");
});

test("uses the native layout width and scrolls only when the diagram still overflows", () => {
  state.width = undefined;
  const long = "Return the saved record to the client application";
  const view = CatalogBlock({ block: { template: "flow", data: {
    title: "Request path", direction: "left-to-right",
    nodes: [{ id: "a", label: "Client" }, { id: "b", label: "API" }],
    edges: [{ from: "a", to: "b", label: "Truy vấn dữ liệu" }, { from: "b", to: "a", label: long }],
  } } });
  const body = view.props.children[1];
  const render = () => elements(body.type(body.props));
  const diagram = render().find((element) => element.props.accessibilityRole === "image")!;
  const onLayout = diagram.props.onLayout as (event: { nativeEvent: { layout: { width: number } } }) => void;
  const measure = (width: number) => onLayout({ nativeEvent: { layout: { width } } });
  const canvas = (rendered: ReturnType<typeof render>) => rendered.find((element) => element.type === "Svg")!.props as
    { width: number; height: number };
  try {
    measure(300);
    const narrow = render();
    expect(canvas(narrow).width).toBeLessThanOrEqual(300);
    expect(canvas(narrow).height).toBeGreaterThan(canvas(narrow).width);
    expect(narrow.some((element) => element.type === "ScrollView")).toBe(false);
    expect(narrow.some((element) => element.props.children === "Truy vấn\ndữ liệu")).toBe(true);
    expect(narrow.some((element) => element.props.children === "1")).toBe(true);
    expect(narrow.filter((element) => Array.isArray(element.props.children) && element.props.children[1] === ". ")
      .map((element) => (element.props.children as string[]).join(""))).toEqual([`1. ${long}`]);
    measure(150);
    expect(render().some((element) => element.type === "ScrollView")).toBe(true);
    measure(1000);
    const wide = render();
    expect(wide.some((element) => element.type === "ScrollView")).toBe(false);
    expect(canvas(wide).width).toBeGreaterThan(canvas(wide).height);
  } finally { state.width = undefined; }
});

test("uses an artifact image and a user-opened source link for the selected gallery slide", () => {
  state.index = 0;
  const ids = [crypto.randomUUID(), crypto.randomUUID()];
  const source = { label: "Trail guide", url: "https://example.test/trail" };
  const data = { title: "Trail", items: ids.map((artifactId, index) =>
    ({ artifactId, alt: `Bridge ${index + 1}`, caption: `Stop ${index + 1}`, source })) };
  const slide = () => {
    const gallery = elements(ImageGallery({ data }));
    const image = gallery.find((element) => element.type === Media)!;
    return [...gallery, ...elements(Media(image.props as Parameters<typeof Media>[0]))];
  };
  const before = slide();
  expect(before.find((element) => element.type === ArtifactImage)?.props).toEqual({ id: ids[0], alt: "Bridge 1" });
  expect(before.find((element) => element.type === WebLink)?.props).toEqual(source);
  const next = before.find((element) => element.props.label === "Next image");
  expect(next?.props.disabled).toBe(false);
  (next?.props.onPress as () => void)();
  const after = slide();
  expect(after.find((element) => element.type === ArtifactImage)?.props).toEqual({ id: ids[1], alt: "Bridge 2" });
  expect(after.some((element) => element.props.children === "Stop 2")).toBe(true);
});

test("uses the proxied image ID and keeps the linked source for the viewer", () => {
  const image = { url: "https://media.example/bridge.png", alt: "Bridge" };
  const artifactId = crypto.randomUUID();
  media.resolutions = [{ kind: "image", url: image.url, artifactId }];
  try {
    const rendered = elements(Media({ image }));
    expect(rendered.find((element) => element.type === ArtifactImage)?.props).toEqual({ id: artifactId, alt: image.alt });
    expect(rendered.find((element) => element.type === WebLink)?.props).toEqual({ label: "Source", url: image.url });
  } finally { media.resolutions = []; }
});

test("shows a media skeleton in previews and a failure message in committed visuals", () => {
  const unresolved = Media({ image: { url: "https://media.example/bridge.png", alt: "Bridge" } });
  const placeholder = elements(unresolved).find((element) => element.type === MediaPlaceholder)!;
  expect(elements(unresolved).some((element) => element.type === "Image" || element.type === ArtifactImage)).toBe(false);
  expect(placeholder.props).toEqual({ alt: "Bridge" });
  media.preview = true;
  try {
    expect(elements(MediaPlaceholder({ alt: "Bridge" })).some((element) => element.props.accessibilityLabel === "Loading media")).toBe(true);
  } finally { media.preview = false; }
  expect(elements(MediaPlaceholder({ alt: "Bridge" })).some((element) => element.props.children === "Could not load this media")).toBe(true);
});

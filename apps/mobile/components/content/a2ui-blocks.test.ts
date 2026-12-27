import { isValidElement, type ReactElement } from "react";
import { expect, test, vi } from "vitest";
import { ArtifactImage, CatalogBlock, ImageGallery } from "./a2ui-blocks";
import { Disclosure, WebLink } from "./primitives";

const selection = vi.hoisted(() => ({ index: 0 }));
vi.mock("react", async (load) => ({
  ...await load<typeof import("react")>(),
  useState: () => [selection.index, (index: number) => { selection.index = index; }],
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

test("uses an artifact image and a user-opened source link for the selected gallery slide", () => {
  selection.index = 0;
  const ids = [crypto.randomUUID(), crypto.randomUUID()];
  const source = { label: "Trail guide", url: "https://example.test/trail" };
  const data = { title: "Trail", items: ids.map((artifactId, index) =>
    ({ artifactId, alt: `Bridge ${index + 1}`, caption: `Stop ${index + 1}`, source })) };
  const before = elements(ImageGallery({ data }));
  expect(before.find((element) => element.type === ArtifactImage)?.props).toEqual({ id: ids[0], alt: "Bridge 1" });
  expect(before.find((element) => element.type === WebLink)?.props).toEqual(source);
  const next = before.find((element) => element.props.label === "Next image");
  expect(next?.props.disabled).toBe(false);
  (next?.props.onPress as () => void)();
  const after = elements(ImageGallery({ data }));
  expect(after.find((element) => element.type === ArtifactImage)?.props).toEqual({ id: ids[1], alt: "Bridge 2" });
  expect(after.some((element) => element.props.children === "Stop 2")).toBe(true);
});

import { expect, test, vi } from "vitest";

vi.mock("react", async (load) => ({
  ...await load<typeof import("react")>(),
  memo: <T,>(component: T) => component,
  useMemo: <T,>(make: () => T) => make(),
  useState: <T,>(initial: T) => [initial, () => {}],
  useId: () => "id",
}));
vi.mock("react-native-enriched-markdown", () => ({ EnrichedMarkdownText: "EnrichedMarkdownText" }));
vi.mock("../shared/text", () => ({ Text: "Text" }));
vi.mock("../../lib/appearance/theme", () => ({ useTheme: () => ({ colors: {} }) }));
vi.mock("../../lib/content/markdown-style", () => ({ markdownStyle: () => ({}) }));
vi.mock("./primitives", () => ({ CodeBlock: () => null, openHttp: () => {} }));

const { BotMarkdown } = await import("./markdown");

test("bot text is not selectable in the transcript, so a long press does not scroll the list to its top", () => {
  const view = (BotMarkdown as unknown as (props: { text: string }) => { props: Record<string, unknown> })({ text: "A long answer" });
  expect(view.props.selectable).toBe(false);
  expect(view.props.contextMenuItems).toBeUndefined();
});

import { createElement } from "react";
import { TextMessagePartProvider } from "@assistant-ui/react";
import { afterEach, expect, test } from "vitest";
import { button, click, mount, settled, type Mounted } from "../bots/connectors/test-dom";
import { loadHighlighter } from "../../lib/highlighter";
import { ChatCodeBlock } from "./code-block";
import MarkdownText from "./markdown-text";

let mounted: Mounted | undefined;
afterEach(() => {
  mounted?.unmount();
  mounted = undefined;
});

const lines = (root: ParentNode) =>
  [...root.querySelectorAll('[data-slot="code-block-line-content"]')].map((line) => line.textContent);

test("a fenced block shows its language and numbered lines, and inline code stays inline", async () => {
  const text = "Run `pnpm dev`:\n\n```toml\nname = \"x\"\n\nport = 1\n```\n";
  mounted = await mount(createElement(TextMessagePartProvider, { text }, createElement<{ smooth?: boolean }>(MarkdownText, { smooth: false })));
  const blocks = mounted.container.querySelectorAll('[data-slot="code-block"]');
  expect(blocks).toHaveLength(1);
  expect(blocks[0]!.querySelector('[data-slot="code-block-title"]')?.textContent).toBe("toml");
  expect(lines(blocks[0]!)).toEqual(['name = "x"', "\n", "port = 1"]);
  expect(blocks[0]!.querySelector("pre")?.hasAttribute("data-numbered")).toBe(true);
  expect(mounted.container.querySelector("p code")?.textContent).toBe("pnpm dev");
});

test("code keeps its text while colors load and while more of it streams in", async () => {
  mounted = await mount(createElement(ChatCodeBlock, { text: "const a = `one", language: "ts" }));
  await loadHighlighter("ts");
  await settled(() => {});
  expect(lines(mounted.container)).toEqual(["const a = `one"]);
  expect(mounted.container.querySelector('[style*="--shiki-light"]')).not.toBeNull();
  await mounted.rerender(createElement(ChatCodeBlock, { text: "const a = `one\n\ntwo`;\nconst b = 2;\n", language: "ts" }));
  expect(lines(mounted.container)).toEqual(["const a = `one", "\n", "two`;", "const b = 2;"]);
});

test("a language name that is an object key is not looked up on the prototype", async () => {
  expect(await loadHighlighter("constructor")).toBeNull();
});

test("wrapping is a toggle and a failed copy says so", async () => {
  mounted = await mount(createElement(ChatCodeBlock, { text: "one line", language: "text" }));
  const { container } = mounted;
  expect(container.querySelector("pre")?.hasAttribute("data-numbered")).toBe(false);
  await click(button(container, "Wrap lines"));
  expect(button(container, "Wrap lines").getAttribute("aria-pressed")).toBe("true");
  expect(container.querySelector("pre")?.hasAttribute("data-wrap")).toBe(true);
  // jsdom has no clipboard, like a page opened over plain HTTP.
  await click(button(container, "Copy code"));
  expect(container.querySelector('[role="status"]')?.textContent).toBe("Could not copy code.");
});

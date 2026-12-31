import { createElement } from "react";
import { HTML_PAGE_SANDBOX } from "@ownbot/client-core";
import { afterEach, expect, test, vi } from "vitest";
import { fileCodeLanguage, prettyJson } from "../../lib/files/code-preview";
import { loadHighlighter } from "../../lib/highlighter";
import { button, click, mount, settled, type Mounted } from "../bots/connectors/test-dom";
import { CodePreview } from "./code-preview";

let mounted: Mounted | undefined;
afterEach(() => {
  mounted?.unmount();
  mounted = undefined;
  vi.restoreAllMocks();
  vi.unstubAllGlobals();
});

test.each([
  ["config.JSON", "json"], ["app.js", "javascript"], ["app.ts", "typescript"], ["app.tsx", "tsx"],
  ["app.jsx", "jsx"], ["app.py", "python"], ["run.sh", "bash"], ["config.yml", "yaml"], ["config.yaml", "yaml"],
  ["config.toml", "toml"], ["query.sql", "sql"], ["app.go", "go"], ["lib.rs", "rust"], ["Main.java", "java"],
  ["main.c", "c"], ["main.cpp", "cpp"], ["style.css", "css"], ["page.html", "html"], ["data.xml", "xml"],
  ["work.diff", "diff"], ["work.patch", "diff"],
])("maps %s to a language the shared highlighter can render", async (name, language) => {
  expect(fileCodeLanguage(name)).toBe(language);
  const highlighter = await loadHighlighter(language);
  expect(highlighter?.highlight("example").lines).toHaveLength(1);
});

test("pretty prints valid JSON without changing literal spelling and bounds expansion", () => {
  const source = '{"data":[900719925474099312345,{},"\\u003c"],"data":true}';
  expect(prettyJson(source)).toBe('{\n  "data": [\n    900719925474099312345,\n    {},\n    "\\u003c"\n  ],\n  "data": true\n}');
  expect(prettyJson("{unfinished")).toBeUndefined();
  expect(prettyJson("[".repeat(65) + "]".repeat(65))).toBeUndefined();
});

test("highlights JSON source and supports pretty print, wrap and copy", async () => {
  const writeText = vi.fn().mockResolvedValue(undefined);
  vi.stubGlobal("navigator", { clipboard: { writeText } });
  const text = '{"name":"Example"}';
  mounted = await mount(createElement(CodePreview, { name: "data.json", text, language: "json", partial: false }));
  const { container } = mounted;
  await loadHighlighter("json");
  await settled(() => {});
  expect(container.querySelector('[style*="--shiki-light"]')).toBeTruthy();
  const lines = () => [...container.querySelectorAll('[data-slot="code-block-line-content"]')].map((line) => line.textContent);
  expect(lines()).toEqual([text]);
  await click(button(container, "Pretty print"));
  expect(lines()).toEqual(["{", '  "name": "Example"', "}"]);
  await click(button(container, "Wrap lines"));
  expect(container.querySelector("pre")?.hasAttribute("data-wrap")).toBe(true);
  await click(button(container, "Copy code"));
  expect(writeText).toHaveBeenCalledExactlyOnceWith('{\n  "name": "Example"\n}');
  await click(button(container, "Pretty print"));
  expect(lines()).toEqual([text]);
});

test("shows HTML as source and passes preview to the existing inert sandbox", async () => {
  vi.stubGlobal("getComputedStyle", window.getComputedStyle.bind(window));
  const text = '<h1>Hello</h1><script>alert(1)</script><img src="https://example.invalid/external.png">';
  mounted = await mount(createElement(CodePreview, { name: "page.html", text, language: "html", partial: false }));
  const { container } = mounted;
  expect(container.querySelector("pre")?.textContent).toBe(text);
  expect(container.querySelector("script")).toBeNull();
  await click(button(container, "Preview"));
  const frame = container.querySelector("iframe")!;
  expect(frame.getAttribute("src")).toMatch(/^\/html-page-viewer\.html#/);
  expect(frame.getAttribute("sandbox")).toBe(HTML_PAGE_SANDBOX);
  expect(frame.hasAttribute("inert")).toBe(true);
  const post = vi.spyOn(frame.contentWindow!, "postMessage");
  await settled(() => frame.dispatchEvent(new window.Event("load")));
  const message = post.mock.calls[0]?.[0];
  expect(message.preview).toBe(true);
  expect(message.html).toContain("script-src 'none'");
  expect(message.html).toContain("img-src data: blob:;");
  expect(message.html).toContain("<h1>Hello</h1>");
  await click(button(container, "Source"));
  expect(container.querySelector("iframe")).toBeNull();
  expect(container.querySelector("pre")?.textContent).toBe(text);
});

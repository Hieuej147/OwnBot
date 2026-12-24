import { TextMessagePartProvider } from "@assistant-ui/react";
import { createElement } from "react";
import { afterEach, expect, test, vi } from "vitest";
import { button, click, mount, type, type Mounted } from "../bots/connectors/test-dom";
import MarkdownText from "./markdown-text";

let view: Mounted | undefined;
afterEach(() => {
  view?.unmount();
  view = undefined;
});

function answer(text: string, isRunning = false) {
  return createElement(TextMessagePartProvider, { text, isRunning },
    createElement<{ smooth: boolean; interactiveTables: boolean }>(MarkdownText, { smooth: false, interactiveTables: true }));
}

const amounts = [
  "| Place | Cost |",
  "| --- | ---: |",
  "| **Việt Nam** | [$1,200](https://example.test/) |",
  "| 日本 | `$20` |",
].join("\n");

const labels = (container: HTMLElement) => Array.from(container.querySelectorAll("tbody tr"), (row) => row.firstElementChild?.textContent);

test("activates header buttons after streaming and cycles through numeric sorts and source order", async () => {
  view = await mount(answer(amounts, true));
  const { container } = view;
  expect(labels(container)).toEqual(["Việt Nam", "日本"]);
  expect(container.querySelector("button, input")).toBeNull();

  await view.rerender(answer(amounts));
  const cost = button(container, "Sort by Cost");
  expect(container.querySelector("input")).toBeNull();
  expect(button(container, "Download CSV")).toBeDefined();
  await click(cost);
  expect(labels(container)).toEqual(["日本", "Việt Nam"]);
  expect(cost.closest("th")?.getAttribute("aria-sort")).toBe("ascending");
  expect(container.querySelector("tbody code")?.textContent).toBe("$20");
  expect(container.querySelector("tbody strong")?.textContent).toBe("Việt Nam");
  expect(container.querySelector("tbody a")?.getAttribute("href")).toBe("https://example.test/");
  await click(cost);
  expect(labels(container)).toEqual(["Việt Nam", "日本"]);
  expect(cost.closest("th")?.getAttribute("aria-sort")).toBe("descending");
  await click(cost);
  expect(labels(container)).toEqual(["Việt Nam", "日本"]);
  expect(cost.closest("th")?.hasAttribute("aria-sort")).toBe(false);
});

test("uses an accessible accent-insensitive filter at exactly eight data rows", async () => {
  const text = amounts + "\n" + Array.from({ length: 6 }, (_, index) => `| Row ${index} | ${index} |`).join("\n");
  view = await mount(answer(text));
  const { container } = view;
  const filter = container.querySelector<HTMLInputElement>('input[aria-label="Filter table rows"]')!;
  await type(filter, "viet");
  expect(labels(container)).toEqual(["Việt Nam"]);
});

test("leaves a single-row table plain", async () => {
  view = await mount(answer(amounts.split("\n").slice(0, 3).join("\n")));
  expect(labels(view.container)).toEqual(["Việt Nam"]);
  expect(view.container.querySelector("button, input")).toBeNull();
});

test("copies the displayed order as CSV with quoted fields and guarded formulas", async () => {
  const writeText = vi.fn(async () => {});
  const previous = Object.getOwnPropertyDescriptor(navigator, "clipboard");
  Object.defineProperty(navigator, "clipboard", { configurable: true, value: { writeText } });
  try {
    view = await mount(answer([
      "| Place | Value |",
      "| --- | --- |",
      '| He said "hello", there | =SUM(1,2) |',
      "| 日本 | 12% |",
    ].join("\n")));
    await click(button(view.container, "Sort by Value"));
    await click(button(view.container, "Copy CSV"));
    expect(writeText).toHaveBeenCalledExactlyOnceWith(
      '"Place","Value"\r\n"日本","12%"\r\n"He said ""hello"", there","\'=SUM(1,2)"',
    );
  } finally {
    if (previous) Object.defineProperty(navigator, "clipboard", previous);
    else Reflect.deleteProperty(navigator, "clipboard");
  }
});

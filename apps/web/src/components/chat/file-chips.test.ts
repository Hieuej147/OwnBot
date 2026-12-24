import { createElement } from "react";
import { FILE_PREVIEW_SIZE_HEADER, FILE_PREVIEW_TEXT_BYTES, FILE_PREVIEW_TYPE_HEADER } from "@ownbot/contracts";
import { afterEach, beforeEach, expect, test, vi } from "vitest";
import { button, click, mount, settled, type Mounted } from "../bots/connectors/test-dom.ts";
import FileChips from "./file-chips.tsx";
import { OpenFileTabContext } from "./file-tabs-context.ts";

let view: Mounted | undefined;
beforeEach(() => {
  vi.stubGlobal("MutationObserver", window.MutationObserver);
  vi.stubGlobal("getComputedStyle", window.getComputedStyle.bind(window));
  vi.stubGlobal("requestAnimationFrame", (callback: FrameRequestCallback) => setTimeout(() => callback(0), 0));
  vi.stubGlobal("cancelAnimationFrame", clearTimeout);
});
afterEach(() => { view?.unmount(); view = undefined; vi.restoreAllMocks(); vi.unstubAllGlobals(); });

const id = "11111111-1111-4111-8111-111111111111";
const textId = "22222222-2222-4222-8222-222222222222";

function previewResponse(type: string, bytes: Uint8Array<ArrayBuffer>, size = bytes.length) {
  return new Response(bytes, { headers: {
    [FILE_PREVIEW_TYPE_HEADER]: type, [FILE_PREVIEW_SIZE_HEADER]: String(size), "content-length": String(bytes.length),
  } });
}

test("file chips open a preview and keep the size and image thumbnail", async () => {
  view = await mount(createElement(FileChips, { attachments: [
    { artifactId: id, name: "Photo.png", mediaType: "image/png", sizeBytes: 2048 },
    { artifactId: textId, name: "Report.md", mediaType: "text/markdown", sizeBytes: 19 },
  ] }));
  const photo = button(view.container, "Preview Photo.png");
  expect(photo?.querySelector("img")?.getAttribute("src")).toBe(`/api/artifacts/${id}/content?inline=1`);
  expect(photo?.textContent).toContain("2 KiB");
  const text = button(view.container, "Preview Report.md");
  expect(text?.textContent).toContain("19 B");
  expect(text?.querySelector("img")).toBeNull();
});

test("renders capped text as source, offers the original download, and closes with Escape", async () => {
  const source = "<svg onload=\"example()\"></svg>".padEnd(FILE_PREVIEW_TEXT_BYTES, " ");
  const fetch = vi.fn(async () => previewResponse("text/plain", new TextEncoder().encode(source), source.length + 1));
  vi.stubGlobal("fetch", fetch);
  view = await mount(createElement(FileChips, { attachments: [
    { artifactId: textId, name: "Source.svg", mediaType: "text/plain", sizeBytes: source.length + 1 },
  ] }));
  const trigger = button(view.container, "Preview Source.svg");
  trigger.focus();
  await click(trigger);
  const dialog = document.querySelector<HTMLElement>('[role="dialog"]')!;
  expect(fetch).toHaveBeenCalledExactlyOnceWith(`/api/artifacts/${textId}/content?preview=1`, expect.anything());
  expect(dialog.querySelector("pre")?.textContent).toBe(source);
  expect(dialog.querySelector("svg[onload]")).toBeNull();
  expect(dialog.textContent).toContain("File shown partly");
  expect(dialog.querySelector("a[download]")?.getAttribute("href")).toBe(`/api/artifacts/${textId}/content`);
  await settled(() => dialog.dispatchEvent(new window.KeyboardEvent("keydown", { key: "Escape", bubbles: true, cancelable: true })));
  expect(document.querySelector('[role="dialog"] pre')).toBeNull();
  expect(document.activeElement).toBe(trigger);
});

test("renders Markdown with the chat renderer, linking remote images and suppressing raw HTML", async () => {
  const markdown = "# Report\n\n![Chart](https://example.test/chart.png)\n\n<script>example()</script>";
  vi.stubGlobal("fetch", vi.fn(async () => previewResponse("text/markdown", new TextEncoder().encode(markdown))));
  view = await mount(createElement(FileChips, { attachments: [
    { artifactId: textId, name: "Report.md", mediaType: "text/markdown", sizeBytes: markdown.length },
  ] }));
  await click(button(view.container, "Preview Report.md"));
  const dialog = document.querySelector('[role="dialog"]')!;
  expect(dialog.querySelector("h1")?.textContent).toBe("Report");
  expect(dialog.querySelector('a[href="https://example.test/chart.png"]')?.textContent).toBe("Chart");
  expect(dialog.querySelector("img, script")).toBeNull();
});

test("releases the image Blob URL when the preview close button is used", async () => {
  const bytes = Uint8Array.of(0x89, 0x50, 0x4e, 0x47, 0x0d, 0x0a, 0x1a, 0x0a);
  vi.stubGlobal("fetch", vi.fn(async () => previewResponse("image/png", bytes)));
  const create = vi.spyOn(URL, "createObjectURL").mockReturnValue("blob:preview");
  const revoke = vi.spyOn(URL, "revokeObjectURL");
  const openFile = vi.fn();
  view = await mount(createElement(OpenFileTabContext.Provider, { value: openFile },
    createElement(FileChips, { inlineImages: true, attachments: [
      { artifactId: id, name: "Photo.png", mediaType: "image/png", sizeBytes: bytes.length },
    ] })));
  await click(button(view.container, "Enlarge Photo.png"));
  expect(openFile).not.toHaveBeenCalled();
  const dialog = document.querySelector<HTMLElement>('[role="dialog"]')!;
  expect(dialog.querySelector("img")?.getAttribute("src")).toBe("blob:preview");
  expect(create).toHaveBeenCalledOnce();
  await click(button(dialog, "Close"));
  expect(revoke).toHaveBeenCalledExactlyOnceWith("blob:preview");
});

test.each([
  ["unsupported", "This file type cannot be previewed."],
  ["too_large", "This file is too large to preview."],
])("keeps the download available when the preview is %s", async (type, message) => {
  vi.stubGlobal("fetch", vi.fn(async () => previewResponse(type, new Uint8Array(), 16 * 1024 * 1024 + 1)));
  view = await mount(createElement(FileChips, { attachments: [
    { artifactId: id, name: "File.pdf", mediaType: "application/pdf", sizeBytes: 16 * 1024 * 1024 + 1 },
  ] }));
  await click(button(view.container, "Preview File.pdf"));
  const dialog = document.querySelector('[role="dialog"]')!;
  expect(dialog.textContent).toContain(message);
  expect(dialog.querySelector("iframe")).toBeNull();
  expect(dialog.querySelector("a[download]")).not.toBeNull();
});

test("passes PDF bytes to the native viewer under an opaque data origin", async () => {
  const bytes = new TextEncoder().encode("%PDF-1.7\n");
  vi.stubGlobal("fetch", vi.fn(async () => previewResponse("application/pdf", bytes)));
  view = await mount(createElement(FileChips, { attachments: [
    { artifactId: id, name: "File.pdf", mediaType: "application/pdf", sizeBytes: bytes.length },
  ] }));
  await click(button(view.container, "Preview File.pdf"));
  const iframe = document.querySelector("iframe")!;
  expect(iframe.src).toBe(`data:application/pdf;base64,${Buffer.from(bytes).toString("base64")}`);
  expect(new URL(iframe.src).origin).toBe("null");
});

test("renders quoted CSV fields and limits the number of displayed rows", async () => {
  const csv = '"North, West","Line 1\nLine 2","He said ""hello"""\r\n' + "1,2,3\r\n".repeat(1000);
  vi.stubGlobal("fetch", vi.fn(async () => previewResponse("text/csv", new TextEncoder().encode(csv))));
  view = await mount(createElement(FileChips, { attachments: [
    { artifactId: id, name: "Report.csv", mediaType: "text/csv", sizeBytes: csv.length },
  ] }));
  await click(button(view.container, "Preview Report.csv"));
  const table = document.querySelector("table")!;
  expect(table.rows).toHaveLength(1000);
  expect([...table.rows[0]!.cells].map((cell) => cell.textContent)).toEqual(["North, West", "Line 1\nLine 2", 'He said "hello"']);
  expect(document.querySelector('[role="dialog"]')?.textContent).toContain("File shown partly");
});

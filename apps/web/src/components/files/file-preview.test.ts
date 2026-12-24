import { FILE_PREVIEW_SIZE_HEADER, FILE_PREVIEW_TYPE_HEADER } from "@ownbot/contracts";
import { createElement } from "react";
import { expect, test, vi } from "vitest";
import { configureApiClient } from "../../api/client";
import { button, click, mount } from "../bots/connectors/test-dom";
import { FilePreview } from "./file-preview";

test.each([
  ["drawing.svg", "image/svg+xml", '<svg xmlns="http://www.w3.org/2000/svg" onload="alert(1)"></svg>', true],
  ["photo.png", "image/png", "image bytes", false],
])("shows streamed %s as a blob image with a checkerboard only for SVG", async (name, type, source, checkerboard) => {
  vi.stubGlobal("getComputedStyle", window.getComputedStyle.bind(window));
  vi.stubGlobal("requestAnimationFrame", (callback: FrameRequestCallback) => setTimeout(() => callback(0), 0));
  vi.stubGlobal("cancelAnimationFrame", clearTimeout);
  const size = String(new TextEncoder().encode(source).byteLength);
  const previous = configureApiClient({ fetch: async () => new Response(source, { headers: {
    [FILE_PREVIEW_TYPE_HEADER]: type, [FILE_PREVIEW_SIZE_HEADER]: size, "content-length": size,
  } }) });
  const create = vi.spyOn(URL, "createObjectURL").mockReturnValue("blob:image-preview");
  const revoke = vi.spyOn(URL, "revokeObjectURL").mockImplementation(() => {});
  const mounted = await mount(createElement(FilePreview, {
    file: { name, sizeBytes: Number(size), previewPath: "/preview", downloadHref: "/download" },
    className: "", children: name,
  }));
  try {
    await click(button(mounted.container, `Preview ${name}`));
    const image = document.querySelector(`img[alt="${name}"]`);
    expect(image?.getAttribute("src")).toBe("blob:image-preview");
    expect(image?.className.includes("bg-[repeating-conic-gradient(#e5e5e5_0_25%,#fff_0_50%)]")).toBe(checkerboard);
    expect(document.querySelector("svg[onload]")).toBeNull();
    expect(create).toHaveBeenCalledExactlyOnceWith(expect.objectContaining({ type }));
    await click(button(document.body, "Close"));
    expect(revoke).toHaveBeenCalledExactlyOnceWith("blob:image-preview");
  } finally {
    mounted.unmount();
    configureApiClient(previous);
    vi.restoreAllMocks();
    vi.unstubAllGlobals();
  }
});

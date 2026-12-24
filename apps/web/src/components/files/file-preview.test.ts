import { FILE_PREVIEW_SIZE_HEADER, FILE_PREVIEW_TYPE_HEADER } from "@ownbot/contracts";
import { createElement } from "react";
import { expect, test, vi } from "vitest";
import { configureApiClient } from "../../api/client";
import { button, click, mount } from "../bots/connectors/test-dom";
import { FilePreview } from "./file-preview";

test("shows streamed SVG in a typed blob image and revokes the URL when closed", async () => {
  vi.stubGlobal("getComputedStyle", window.getComputedStyle.bind(window));
  vi.stubGlobal("requestAnimationFrame", (callback: FrameRequestCallback) => setTimeout(() => callback(0), 0));
  vi.stubGlobal("cancelAnimationFrame", clearTimeout);
  const source = '<svg xmlns="http://www.w3.org/2000/svg" onload="alert(1)"></svg>';
  const size = String(new TextEncoder().encode(source).byteLength);
  const previous = configureApiClient({ fetch: async () => new Response(source, { headers: {
    [FILE_PREVIEW_TYPE_HEADER]: "image/svg+xml", [FILE_PREVIEW_SIZE_HEADER]: size, "content-length": size,
  } }) });
  const create = vi.spyOn(URL, "createObjectURL").mockReturnValue("blob:svg-preview");
  const revoke = vi.spyOn(URL, "revokeObjectURL").mockImplementation(() => {});
  const mounted = await mount(createElement(FilePreview, {
    file: { name: "drawing.svg", sizeBytes: Number(size), previewPath: "/preview", downloadHref: "/download" },
    className: "", children: "drawing.svg",
  }));
  try {
    await click(button(mounted.container, "Preview drawing.svg"));
    expect(document.querySelector('img[alt="drawing.svg"]')?.getAttribute("src")).toBe("blob:svg-preview");
    expect(document.querySelector("svg[onload]")).toBeNull();
    expect(create).toHaveBeenCalledExactlyOnceWith(expect.objectContaining({ type: "image/svg+xml" }));
    await click(button(document.body, "Close"));
    expect(revoke).toHaveBeenCalledExactlyOnceWith("blob:svg-preview");
  } finally {
    mounted.unmount();
    configureApiClient(previous);
    vi.restoreAllMocks();
    vi.unstubAllGlobals();
  }
});

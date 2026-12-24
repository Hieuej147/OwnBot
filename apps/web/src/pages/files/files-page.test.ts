import { createElement } from "react";
import { QueryClient, QueryClientProvider } from "@tanstack/react-query";
import { MemoryRouter } from "react-router-dom";
import { afterEach, beforeEach, expect, test, vi } from "vitest";
import type { LibraryFile } from "@ownbot/contracts";
import { button, click, field, mount, settled, type, type Mounted } from "../../components/bots/connectors/test-dom";

const mocks = vi.hoisted(() => ({ list: vi.fn() }));
vi.mock("../../api/artifacts", () => ({
  listLibraryFiles: mocks.list,
  artifactContentUrl: (id: string, inline = false) => `/api/artifacts/${id}/content${inline ? "?inline=1" : ""}`,
  artifactPreviewPath: (id: string) => `/api/artifacts/${id}/content?preview=1`,
}));
const botId = "00000000-0000-4000-8000-0000000000b1";
vi.mock("../../hooks/use-media-query", () => ({ useMediaQuery: () => true }));
vi.mock("../../components/files/file-preview", () => ({
  FilePreviewContent: ({ file }: { file: { name: string } }) => createElement("p", { "data-testid": "file-view" }, `Viewing ${file.name}`),
}));
vi.mock("../../app/use-app-frame", () => ({ useAppFrame: () => ({ bots: [{ id: botId, name: "Writer" }] }) }));
const { default: FilesPage } = await import("./files-page");

let sequence = 0;
function file(name: string, mediaType: LibraryFile["mediaType"], extra: Partial<LibraryFile> = {}): LibraryFile {
  const id = `00000000-0000-4000-8000-${String(++sequence).padStart(12, "0")}`;
  return {
    id, familyId: id, version: 1, versionCount: 1, uploaded: false, name, mediaType, sizeBytes: 1024, sha256: "a".repeat(64),
    botId, channelId: null, source: { threadId: "00000000-0000-4000-8000-0000000000c1", runId: "00000000-0000-4000-8000-0000000000d1" },
    createdAt: new Date().toISOString(), ...extra,
  };
}

let view: Mounted | undefined;
beforeEach(() => window.localStorage.clear());
afterEach(() => {
  view?.unmount();
  view = undefined;
  vi.resetAllMocks();
});

async function show() {
  const client = new QueryClient({ defaultOptions: { queries: { retry: false } } });
  view = await mount(createElement(QueryClientProvider, { client }, createElement(MemoryRouter, null, createElement(FilesPage))));
  await settled(() => {});
  return view.container;
}
const names = (container: HTMLElement) => [...container.querySelectorAll('[aria-label="Files"] li')]
  .map((item) => item.querySelector(".font-medium")?.textContent);

test("lists files with their bot, versions and chat, filters by type and search, and keeps the view", async () => {
  const sheet = file("Ngân sách.xlsx", "application/vnd.openxmlformats-officedocument.spreadsheetml.sheet", { versionCount: 3 });
  mocks.list.mockResolvedValue({ files: [sheet, file("notes.md", "text/markdown"), file("app.py", "text/plain", { uploaded: true, botId: null })], nextCursor: null });
  const container = await show();
  expect(mocks.list).toHaveBeenCalledWith({ madeByBots: false, cursor: undefined });
  expect(names(container)).toEqual(["Ngân sách.xlsx", "notes.md", "app.py"]);
  expect(container.textContent).toContain("Writer · 1 KiB");
  expect(container.textContent).toContain("3 versions");
  expect(container.querySelector('a[href="/c/00000000-0000-4000-8000-0000000000c1"]')?.textContent).toBe("Open chat");
  await click(button(container, "Preview Ngân sách.xlsx"));
  await click(button(container, "Preview notes.md"));
  const panel = container.querySelector('[aria-label="Open files"]')!;
  expect([...panel.querySelectorAll('[role="tab"]')].map((tab) => tab.textContent)).toEqual(["Ngân sách.xlsx", "notes.md"]);
  expect(panel.querySelector('[data-testid="file-view"]')?.textContent).toBe("Viewing notes.md");
  await click(button(container, "Close notes.md"));
  await click(button(container, "Close Ngân sách.xlsx"));
  expect(container.querySelector('[aria-label="Open files"]')).toBeNull();
  await click(button(container, "Code"));
  expect(names(container)).toEqual(["app.py"]);
  expect(container.textContent).toContain("You · 1 KiB");
  await click(button(container, "All"));
  await type(container.querySelector<HTMLInputElement>("[aria-label=\"Search files\"]")!, "ngan sach");
  expect(names(container)).toEqual(["Ngân sách.xlsx"]);
  await type(container.querySelector<HTMLInputElement>("[aria-label=\"Search files\"]")!, "budget");
  expect(container.textContent).toContain("No files match.");
  await click(button(container, "Show as list"));
  expect(window.localStorage.getItem("ownbot:file-library-view")).toBe("list");
});

test("server filters reload the list, and Load more fetches the next page", async () => {
  const first = file("a.md", "text/markdown");
  mocks.list.mockResolvedValueOnce({ files: [first], nextCursor: first.id })
    .mockResolvedValueOnce({ files: [file("b.md", "text/markdown")], nextCursor: null })
    .mockResolvedValue({ files: [], nextCursor: null });
  const container = await show();
  await click(button(container, "Load more"));
  expect(mocks.list).toHaveBeenLastCalledWith({ madeByBots: false, cursor: first.id });
  expect(names(container)).toEqual(["a.md", "b.md"]);
  await type(container.querySelector<HTMLSelectElement>("[aria-label=\"Bot\"]")!, botId);
  await click(field(container, "Made by bots"));
  expect(mocks.list).toHaveBeenLastCalledWith({ botId, madeByBots: true, cursor: undefined });
  // The filtered reload can still be loading on a slow machine.
  await vi.waitFor(() => expect(container.textContent).toContain("No files match."));
});

test("a failed first load offers Retry", async () => {
  mocks.list.mockRejectedValueOnce(new Error("offline")).mockResolvedValue({ files: [], nextCursor: null });
  const container = await show();
  expect(container.textContent).toContain("Could not load files.");
  await click(button(container, "Retry"));
  expect(container.textContent).toContain("Files your bots make and files you attach show up here.");
});

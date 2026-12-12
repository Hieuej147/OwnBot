import { afterEach, beforeEach, describe, expect, test, vi } from "vitest";
import { exportFilename, fetchThreadExport } from "./export.ts";

const THREAD = "11111111-2222-4333-8444-555555555555";

const fetchMock = vi.fn(async (_input: RequestInfo | URL, _init?: RequestInit) => new Response(""));

beforeEach(() => {
  vi.stubGlobal("fetch", fetchMock);
});

afterEach(() => {
  fetchMock.mockReset();
  fetchMock.mockImplementation(async () => new Response(""));
  vi.unstubAllGlobals();
});

describe("exportFilename", () => {
  test("reads the quoted filename of the server", () => {
    expect(exportFilename('attachment; filename="my-chat-11111111.json"', "json")).toBe(
      "my-chat-11111111.json",
    );
  });

  test.each([
    ["../../etc/passwd", "passwd"],
    ["a\\b\\c.md", "c.md"],
    ["/abs/path.md", "path.md"],
  ])("drops the directory part of %s", (suggested, expected) => {
    expect(exportFilename(`attachment; filename="${suggested}"`, "md")).toBe(expected);
  });

  test.each([[null], [""], ["attachment"], ['attachment; filename=""'], ['attachment; filename="/"']])(
    "falls back to a name from the format when the header is %j",
    (header) => {
      expect(exportFilename(header, "md")).toBe("thread-export.md");
    },
  );
});

describe("fetchThreadExport", () => {
  test.each(["json", "md"] as const)("requests format=%s of the thread", async (format) => {
    fetchMock.mockResolvedValueOnce(new Response("body"));

    await fetchThreadExport(THREAD, format);

    expect(fetchMock.mock.calls[0]?.[0]).toBe(`/api/threads/${THREAD}/export?format=${format}`);
  });

  test("returns the body and the suggested file name", async () => {
    fetchMock.mockResolvedValueOnce(
      new Response('{"a":1}', {
        headers: { "content-disposition": 'attachment; filename="chat-11111111.json"' },
      }),
    );

    const exported = await fetchThreadExport(THREAD, "json");

    expect(exported.filename).toBe("chat-11111111.json");
    expect(await exported.blob.text()).toBe('{"a":1}');
  });

  test("throws on a non-2xx status", async () => {
    fetchMock.mockResolvedValueOnce(new Response("{}", { status: 404 }));

    await expect(fetchThreadExport(THREAD, "md")).rejects.toThrow("404");
  });
});

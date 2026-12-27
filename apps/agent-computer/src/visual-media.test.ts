import type { IncomingMessage } from "node:http";
import { Readable } from "node:stream";
import { expect, test, vi } from "vitest";
import { VISUAL_MEDIA_LIMITS } from "../../../packages/contracts/src/visual-media.ts";
import { VISUAL_MEDIA_HEADERS, boundedVisualMedia, openVisualMedia } from "./visual-media.ts";

const signal = () => new AbortController().signal;
const reply = (statusCode: number, headers: IncomingMessage["headers"] = {}) =>
  Object.assign(Readable.from([Buffer.from("fixture")]), { statusCode, headers }) as IncomingMessage;

test("opens every redirect through the computer transport and follows relative redirects", async () => {
  const open = vi.fn<(url: URL, signal: AbortSignal) => Promise<IncomingMessage>>()
    .mockResolvedValueOnce(reply(302, { location: "https://cdn.example/photo" }))
    .mockResolvedValueOnce(reply(307, { location: "/photo.png" }))
    .mockResolvedValueOnce(reply(200, { "content-length": "7" }));
  const result = await openVisualMedia("https://images.example/photo#top", 7, signal(), open);
  expect(result.length).toBe("7");
  expect(open.mock.calls.map(([url]) => url.href)).toEqual([
    "https://images.example/photo", "https://cdn.example/photo", "https://cdn.example/photo.png",
  ]);
  result.response.destroy();
});

test.each(["http://cdn.example/photo.png", "https://127.0.0.1/file", "https://169.254.169.254/file", "https://[::ffff:10.0.0.1]/file"])(
  "rejects disallowed redirect %s before issuing a request",
  async (location) => {
    const open = vi.fn(async () => reply(302, { location }));
    await expect(openVisualMedia("https://images.example/photo", 7, signal(), open)).rejects.toThrow();
    expect(open).toHaveBeenCalledTimes(1);
  },
);

test("limits redirect hops and rejects an oversized response before reading the body", async () => {
  const loop = vi.fn(async () => reply(301, { location: "/photo" }));
  await expect(openVisualMedia("https://images.example/photo", 7, signal(), loop)).rejects.toThrow();
  expect(loop).toHaveBeenCalledTimes(VISUAL_MEDIA_LIMITS.redirects + 1);
  const oversized = reply(200, { "content-length": "8" });
  await expect(openVisualMedia("https://images.example/photo", 7, signal(), async () => oversized))
    .rejects.toMatchObject({ code: "too_large" });
  expect(oversized.destroyed).toBe(true);
});

test("caps streamed response bodies without a Content-Length", async () => {
  const body = (max: number) => boundedVisualMedia(Readable.from([Buffer.alloc(3), Buffer.alloc(4)]), max);
  await expect(Readable.from(body(7)).toArray()).resolves.toHaveLength(2);
  await expect(Readable.from(body(6)).toArray()).rejects.toMatchObject({ code: "too_large" });
});

test("cancels an in-flight redirected request when the parent ends", async () => {
  const parent = new AbortController();
  let start!: () => void;
  const started = new Promise<void>((resolve) => { start = resolve; });
  const open = vi.fn<(url: URL, signal: AbortSignal) => Promise<IncomingMessage>>()
    .mockResolvedValueOnce(reply(302, { location: "/slow" }))
    .mockImplementationOnce((_url, signal) => new Promise((_resolve, reject) => {
      signal.addEventListener("abort", () => reject(signal.reason), { once: true });
      start();
    }));
  const pending = openVisualMedia("https://images.example/photo", 7, parent.signal, open);
  const outcome = expect(pending).rejects.toMatchObject({ name: "AbortError" });
  await started;
  parent.abort();
  await outcome;
  expect(open.mock.calls[0]?.[1]).toBe(open.mock.calls[1]?.[1]);
});

test("media requests name a generic client, since some hosts refuse requests without a User-Agent", () => {
  // Wikimedia answers 403 to a request with no User-Agent.
  expect(VISUAL_MEDIA_HEADERS["user-agent"]).toBe("OwnBot-media/1.0");
  expect(VISUAL_MEDIA_HEADERS["accept-encoding"]).toBe("identity");
});

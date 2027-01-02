import type { AuditRecord } from "@ownbot/adapter-kit";
import { FakeArtifactStore } from "@ownbot/adapters";
import { FETCH_URL_TOOL, VISUAL_MEDIA_LIMITS, defaultPolicy, type VisualMediaKind } from "@ownbot/contracts";
import { type Db, insertArtifactVersions } from "@ownbot/db";
import { expect, test, vi } from "vitest";
import { createActionGateway } from "../gateway/gateway.ts";
import { classifyVisualMedia, createVisualMediaResolver } from "./visual-media.ts";

vi.mock("@ownbot/db", async (load) => ({
  ...await load<typeof import("@ownbot/db")>(),
  getArtifactByOperation: vi.fn(async () => undefined),
  insertArtifactVersions: vi.fn(),
}));

const png = Buffer.from("89504e470d0a1a0a", "hex");
const url = "https://images.example/photo.png";
const scope = { userId: crypto.randomUUID(), botId: crypto.randomUUID(), threadId: crypto.randomUUID(),
  runId: crypto.randomUUID(), initiator: "person" as const };

test.each<[VisualMediaKind, string, Buffer]>([
  ["image", "image/png", png],
  ["image", "image/jpeg", Buffer.from("ffd8ff", "hex")],
  ["image", "image/gif", Buffer.from("GIF89a")],
  ["image", "image/webp", Buffer.from("RIFF0000WEBP")],
  ["image", "image/avif", Buffer.from("000000186674797061766966000000006d69663161766966", "hex")],
  ["video", "video/mp4", Buffer.from("00000018667479706d7034320000000069736f6d6d703432", "hex")],
  ["video", "video/webm", Buffer.from("1a45dfa3874282847765626d", "hex")],
  ["audio", "audio/webm", Buffer.from("1a45dfa3874282847765626d", "hex")],
  ["audio", "audio/mpeg", Buffer.from("ID3")],
  ["audio", "audio/ogg", Buffer.from("OggS")],
  ["audio", "audio/wav", Buffer.from("RIFF0000WAVE")],
  ["audio", "audio/mp4", Buffer.from("00000018667479704d3441200000000069736f6d6d703432", "hex")],
  ["audio", "audio/aac", Buffer.from("fff15080001ffc", "hex")],
  ["model", "model/gltf-binary", Buffer.from("676c544602000000", "hex")],
])("sniffs %s as %s from its bytes", (kind, mime, bytes) => {
  expect(classifyVisualMedia(kind, "fixture", bytes).mediaType).toBe(mime);
});

test("refuses active content and bytes belonging to a different media kind", () => {
  expect(() => classifyVisualMedia("image", "fixture", Buffer.from("<svg/>"))).toThrow("unsupported_type");
  expect(() => classifyVisualMedia("image", "fixture", Buffer.from("<!doctype html>"))).toThrow("unsupported_type");
  expect(() => classifyVisualMedia("video", "fixture", png)).toThrow("unsupported_type");
  const heic = Buffer.from("000000186674797068656963000000006d69663168656963", "hex");
  expect(() => classifyVisualMedia("video", "fixture", heic)).toThrow("unsupported_type");
  expect(() => classifyVisualMedia("video", "fixture", Buffer.from("1a45dfa38b4282886d6174726f736b61", "hex"))).toThrow("unsupported_type");
});

function fixture(bytes = png, maxBytes = VISUAL_MEDIA_LIMITS.video as number, decision: "allow" | "ask" = "allow") {
  const rows: AuditRecord[] = [];
  const store = new FakeArtifactStore();
  const gateway = createActionGateway({
    mode: "always_allow",
    policies: { load: async () => defaultPolicy({ personalRules: [{ id: "media", label: "Media", botId: null, effect: decision,
      match: { tools: [FETCH_URL_TOOL] } }] }) },
    audit: { async append(row) { rows.push(row); return { id: String(rows.length) }; } },
  });
  const artifactId = crypto.randomUUID();
  const insert = vi.mocked(insertArtifactVersions);
  insert.mockClear().mockImplementation(async (_db, _user, inputs) =>
    inputs.map((input) => ({ ...input, id: artifactId })) as Awaited<ReturnType<typeof insertArtifactVersions>>);
  const fetch = vi.fn<Parameters<typeof createVisualMediaResolver>[0]["fetch"]>(
    async (_input, _permit, _signal, save) => {
      expect(rows.at(-1)).toMatchObject({ eventType: "action.decided", decision: "allow", target: { host: "images.example" } });
      return save(new Response(Uint8Array.from(bytes)).body!);
    },
  );
  const resolve = createVisualMediaResolver({ db: {} as Db, store, scope, gateway, fetch, maxBytes, signal: new AbortController().signal });
  return { resolve, insert, fetch, rows, artifactId, store };
}

test("audits before the computer fetch and deduplicates concurrent requests within a run", async () => {
  const { resolve, insert, fetch, rows, artifactId, store } = fixture();
  const [first, second] = await Promise.all([resolve(url, "image", "show"), resolve(url + "#caption", "image", "update")]);
  expect(first).toEqual({ url, kind: "image", artifactId });
  expect(second).toEqual(first);
  expect(fetch).toHaveBeenCalledTimes(1);
  expect(fetch.mock.calls[0]?.[0]).toEqual({ url, kind: "image", maxBytes: VISUAL_MEDIA_LIMITS.image });
  expect(rows).toHaveLength(1);
  expect(rows[0]).toMatchObject({ userId: scope.userId, botId: scope.botId, threadId: scope.threadId, runId: scope.runId, initiatorKind: "person", action: FETCH_URL_TOOL, intent: "fetch", toolCallId: "show" });
  expect(insert).toHaveBeenCalledWith(expect.anything(), scope.userId, [expect.objectContaining({
    userId: scope.userId, botId: scope.botId, source: { threadId: scope.threadId, runId: scope.runId, toolCallId: "show" },
    mediaType: "image/png",
  })]);
  const { storageKey } = insert.mock.calls[0]![2][0]!;
  expect(await store.get({ userId: scope.userId, storageKey })).toMatchObject({ sizeBytes: png.length });
  expect(await store.get({ userId: crypto.randomUUID(), storageKey })).toBeNull();
});

test("keeps the visual usable when a fetch requires approval or fails validation", async () => {
  const refused = fixture(png, 10, "ask");
  await expect(refused.resolve(url, "image", "show")).resolves.toBeUndefined();
  expect(refused.fetch).not.toHaveBeenCalled();
  expect(refused.rows[0]).toMatchObject({ decision: "ask" });

  const oversized = fixture(png, png.length - 1);
  await expect(oversized.resolve(url, "image", "show")).resolves.toBeUndefined();
  await expect(oversized.resolve(url, "image", "update")).resolves.toBeUndefined();
  expect(oversized.fetch).toHaveBeenCalledTimes(1);
  expect(oversized.rows.map(({ eventType }) => eventType)).toEqual(["action.decided", "action.failed"]);
  expect(oversized.insert).not.toHaveBeenCalled();
});

test("leaves recognized embeds in the existing player path", async () => {
  const { resolve, fetch, rows } = fixture();
  await expect(resolve("https://youtu.be/aqz-KE-bpKQ", "video", "show")).resolves.toBeUndefined();
  expect(fetch).not.toHaveBeenCalled();
  expect(rows).toHaveLength(0);
});

test("shares the total byte budget across files", async () => {
  const { resolve, fetch, store } = fixture();
  // Reuse the same bytes and count the stream without holding all the blobs in memory.
  const chunk = Buffer.alloc(1024 ** 2);
  png.copy(chunk);
  fetch.mockImplementation(async ({ maxBytes }, _permit, _signal, save) => save(new ReadableStream({
    start(controller) {
      for (let offset = 0; offset < maxBytes; offset += chunk.length) controller.enqueue(chunk);
      controller.close();
    },
  })));
  vi.spyOn(store, "put").mockImplementation(async ({ bytes }) => {
    let sizeBytes = 0;
    for await (const part of bytes) sizeBytes += part.byteLength;
    return { sizeBytes, head: png, storageKey: crypto.randomUUID(), sha256: "" };
  });
  const files = VISUAL_MEDIA_LIMITS.runBytes / VISUAL_MEDIA_LIMITS.image;
  for (let index = 0; index < files; index++) {
    await expect(resolve(url + "?file=" + index, "image", "show")).resolves.toBeDefined();
  }
  await expect(resolve(url + "?file=extra", "image", "show")).resolves.toBeUndefined();
  expect(fetch).toHaveBeenCalledTimes(files);
});

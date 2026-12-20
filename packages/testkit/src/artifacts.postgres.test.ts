import { mkdtemp, readdir, rm } from "node:fs/promises";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { eq } from "drizzle-orm";
import { afterEach, beforeEach, describe, expect, test } from "vitest";
import { LocalArtifactStore } from "@ownbot/adapters";
import { ATTACHMENTS_MAX_COUNT, ArtifactSummarySchema, HtmlPageSurfaceSchema, ThreadSurfaceBodySchema, UiShowResultSchema } from "@ownbot/contracts";
import { appendMessages, artifacts, claimRunLease, createBot, createChannel, createDb, createRun, createThread, deleteUsersByIds, listReplyAttachments, replyAttachmentOperationKey, type DatabaseHandle } from "@ownbot/db";
import { createUiShowRun } from "@ownbot/runner/executor/ui-show.ts";
import { commitArtifactVersions, createArtifactVersion, stageArtifactVersion } from "@ownbot/runner/services/artifacts.ts";
import { createApp } from "@ownbot/server";
import { asUser, seedActor } from "./harness.ts";

describe.skipIf(process.env.VERIFY_DATABASE !== "1")("artifact versions and content routes", () => {
  let handle: DatabaseHandle;
  let userId: string;
  let botId: string;
  let directory: string;
  let store: LocalArtifactStore;
  let app: ReturnType<typeof createApp>;
  let actors: string[];
  const png = Buffer.from("89504e470d0a1a0a", "hex");
  const report = Buffer.from("Résumé\n");

  beforeEach(async () => {
    handle = createDb();
    userId = await seedActor(handle.db);
    actors = [userId];
    botId = (await createBot(handle.db, { userId, name: "Writer" })).id;
    directory = await mkdtemp(join(tmpdir(), "ownbot-artifacts-pg-"));
    store = await LocalArtifactStore.open(directory, 0);
    app = createApp({ db: handle.db, artifactStore: store });
  });
  afterEach(async () => {
    try { await deleteUsersByIds(handle.db, actors); }
    finally { await handle.close(); await rm(directory, { recursive: true, force: true }); }
  });

  const rows = () => handle.db.select().from(artifacts).where(eq(artifacts.userId, userId));
  const blobs = async () => (await readdir(directory)).includes(userId) ? readdir(join(directory, userId)) : [];
  async function create(name: string, operationKey: string, bytes: Uint8Array = report, options: { channelId?: string; maxBytes?: number } = {}) {
    return createArtifactVersion(handle.db, store, {
      userId, botId, channelId: options.channelId ?? null, name, operationKey,
      bytes: (async function* () { yield bytes; })(),
    }, options.maxBytes);
  }

  test("serializes concurrent versions, reuses an operation and splits versions by channel and user scope", async () => {
    const [first, second] = await Promise.all([create("report.md", "one"), create("REPORT.MD", "two")]);
    expect([first.version, second.version].sort()).toEqual([1, 2]);
    expect(first.familyId).toBe(second.familyId);
    expect([first, second].find(({ version }) => version === 1)?.id).toBe(first.familyId);
    expect(await create("changed.svg", "one")).toEqual(first);
    const channelId = (await createChannel(handle.db, { userId, name: "Reports" })).id;
    expect(await create("report.md", "channel", report, { channelId })).toMatchObject({ version: 1, channelId });
    expect(await rows()).toHaveLength(3);
    expect(await blobs()).toHaveLength(3);
  });

  test("stores and reads an artifact size above the signed 32-bit boundary", async () => {
    const created = await create("large.txt", "bigint");
    const sizeBytes = 2_147_483_648;
    await handle.db.update(artifacts).set({ sizeBytes }).where(eq(artifacts.id, created.id));
    expect((await rows())[0]).toMatchObject({ sizeBytes });
  });

  test("concurrent replays leave only the winning blob", async () => {
    const [first, second] = await Promise.all([create("same.md", "same"), create("same.md", "same")]);
    expect(first.id).toBe(second.id);
    expect(await rows()).toHaveLength(1);
    expect(await blobs()).toEqual([first.storageKey]);
  });

  test("invalid files leave neither rows nor blobs, including temporary files", async () => {
    await expect(create("large.txt", "large", report, { maxBytes: 1 })).rejects.toMatchObject({ code: "too_large" });
    await expect(create("bad.exe", "exe")).rejects.toMatchObject({ code: "unsupported_type" });
    await expect(create("not.png", "png")).rejects.toMatchObject({ code: "unsupported_type" });
    await expect(create("non-utf8.md", "encoding", Uint8Array.of(0xff))).rejects.toMatchObject({ code: "unsupported_type" });
    expect(await rows()).toEqual([]);
    expect(await blobs()).toEqual([]);
  });

  test("reply attachments are user and run scoped, with an atomic count limit", async () => {
    const thread = await createThread(handle.db, { userId, botId });
    const run = await createRun(handle.db, { threadId: thread.id, status: "queued" });
    const scope = { userId, threadId: thread.id, runId: run.id };
    const lease = await claimRunLease(handle.db, { ...scope, owner: crypto.randomUUID(), durationMs: 30_000 });
    if (!lease || typeof lease === "string") throw new Error("Could not claim the test run");
    const other = await seedActor(handle.db);
    actors.push(other);
    const effectId = crypto.randomUUID();
    const input = {
      userId, botId, channelId: null, source: { threadId: thread.id, runId: run.id, toolCallId: "attach" },
      lease, sniffImage: true,
    };
    const image = await createArtifactVersion(handle.db, store, {
      ...input, name: "screenshot.txt", operationKey: replyAttachmentOperationKey(effectId, 0),
      bytes: (async function* () { yield png.subarray(0, 2); yield png.subarray(2); })(),
    });
    const text = await createArtifactVersion(handle.db, store, {
      ...input, name: "notes.txt", operationKey: replyAttachmentOperationKey(effectId, 1),
      bytes: (async function* () { yield report; })(),
    });
    expect(await listReplyAttachments(handle.db, scope, effectId)).toEqual([
      { artifactId: image.id, name: "screenshot.txt.png", mediaType: "image/png", sizeBytes: png.length },
      { artifactId: text.id, name: "notes.txt", mediaType: "text/plain", sizeBytes: report.length },
    ]);
    expect(await listReplyAttachments(handle.db, { ...scope, userId: other })).toEqual([]);
    expect(await listReplyAttachments(handle.db, { ...scope, runId: crypto.randomUUID() })).toEqual([]);
    for (const url of [`/api/artifacts/${image.id}`, `/api/artifacts/${image.id}/content?inline=1`]) {
      const hidden = await app.request(url, { headers: asUser(other) });
      expect(hidden.status).toBe(404);
      expect(await hidden.json()).toEqual({ error: "not_found" });
    }
    const content = await app.request(`/api/artifacts/${image.id}/content?inline=1`, { headers: asUser(userId) });
    expect(content.headers.get("content-disposition")).toMatch(/^inline;/);
    expect(Buffer.from(await content.arrayBuffer())).toEqual(png);

    const nextEffectId = crypto.randomUUID();
    const stage = (index: number) => stageArtifactVersion(store, {
      ...input, operationKey: replyAttachmentOperationKey(nextEffectId, index), name: `file-${index}.txt`,
      bytes: (async function* () { yield report; })(),
    });
    const staged = await Promise.all(Array.from({ length: ATTACHMENTS_MAX_COUNT - 1 }, (_, index) => stage(index)));
    await expect(commitArtifactVersions(handle.db, store, userId, staged)).rejects.toMatchObject({ code: "too_many_files" });
    expect(await listReplyAttachments(handle.db, scope)).toHaveLength(2);
    expect(await blobs()).toHaveLength(2);
  });

  test("streams scoped content with safe disposition and masks malformed, foreign and missing blobs", async () => {
    const [file, image] = await Promise.all([create("Résumé.md", "text"), create("photo.png", "image", png)]);
    const summary = await app.request(`/api/artifacts/${file.id}`, { headers: asUser(userId) });
    expect(summary.status).toBe(200);
    expect(ArtifactSummarySchema.parse(await summary.json())).toMatchObject({ id: file.id, source: null, channelId: null, name: file.name, sha256: file.sha256 });
    const get = (id: string, inline = false, actor = userId) => app.request(`/api/artifacts/${id}/content${inline ? "?inline=1" : ""}`, { headers: asUser(actor) });
    const text = await get(file.id, true);
    expect(text.status).toBe(200);
    expect(text.headers.get("content-type")).toBe("text/markdown; charset=utf-8");
    expect(text.headers.get("content-length")).toBe(String(report.length));
    expect(text.headers.get("content-disposition")).toBe("attachment; filename=\"Resume.md\"; filename*=UTF-8''R%C3%A9sum%C3%A9.md");
    expect(text.headers.get("cache-control")).toBe("private, no-store");
    expect(text.headers.get("content-security-policy")).toBe("default-src 'none'; sandbox");
    expect(text.headers.get("x-content-type-options")).toBe("nosniff");
    expect(Buffer.from(await text.arrayBuffer())).toEqual(report);
    const download = await get(image.id);
    expect(download.headers.get("content-disposition")).toMatch(/^attachment;/);
    await download.arrayBuffer();
    const inline = await get(image.id, true);
    expect(inline.headers.get("content-disposition")).toMatch(/^inline;/);
    expect(inline.headers.get("content-type")).toBe("image/png");
    expect(Buffer.from(await inline.arrayBuffer())).toEqual(png);
    const other = await seedActor(handle.db);
    actors.push(other);
    const previewPath = `/api/artifacts/${file.id}/content?preview=1`;
    const preview = await app.request(previewPath, { headers: asUser(userId) });
    expect(preview.headers.get("content-type")).toBe("text/plain; charset=utf-8");
    expect(preview.headers.get("x-ownbot-preview-type")).toBe("text/markdown");
    expect(preview.headers.get("content-disposition")).toMatch(/^attachment;/);
    expect(Buffer.from(await preview.arrayBuffer())).toEqual(report);
    expect(await (await app.request(previewPath, { headers: asUser(other) })).json()).toEqual({ error: "not_found" });
    await rm(join(directory, userId, file.storageKey));
    for (const result of [await get("malformed"), await get(crypto.randomUUID()), await get(image.id, false, other), await get(file.id)]) {
      expect(result.status).toBe(404);
      expect(await result.json()).toEqual({ error: "not_found" });
    }
    expect((await app.request(`/api/artifacts/${file.id}`, { headers: asUser(userId) })).status).toBe(404);
    const offline = createApp({ db: handle.db });
    const unavailable = await offline.request(`/api/artifacts/${image.id}/content`, { headers: asUser(userId) });
    expect(unavailable.status).toBe(503);
    expect(await unavailable.json()).toEqual({ error: "storage_unavailable" });
  });

  test.each([
    { component: "Video", name: "clip.mp4", mediaType: "video/mp4", kind: "video", bytes: Buffer.from("00000010667479706d70343200000000", "hex") },
    { component: "AudioPlayer", name: "clip.mp3", mediaType: "audio/mpeg", kind: "audio", bytes: Buffer.from("ID3test") },
  ])("scopes $component artifacts to their owner and hides their content from other users", async ({ component, name, mediaType, kind, bytes }) => {
    const file = await create(name, kind, bytes);
    const other = await seedActor(handle.db);
    actors.push(other);
    const otherBot = await createBot(handle.db, { userId: other, name: "Other bot" });
    const [thread, otherThread] = await Promise.all([
      createThread(handle.db, { userId, botId }), createThread(handle.db, { userId: other, botId: otherBot.id }),
    ]);
    const input = { components: [{ id: "root", component, artifactId: { path: "/clip" } }], data: { clip: file.id }, summary: "A clip." };
    const show = (actor: string, threadId: string, clip = file.id) => {
      const ui = createUiShowRun({ db: handle.db, userId: actor, threadId, botName: "Writer" });
      const toolCallId = crypto.randomUUID();
      const args = { ...input, data: { clip } };
      ui.begin(toolCallId, JSON.stringify(args));
      return ui.show(toolCallId, crypto.randomUUID(), args);
    };
    expect(UiShowResultSchema.parse(await show(userId, thread.id)).status).toBe("shown");
    const image = await create("poster.png", "poster", png);
    expect(await show(userId, thread.id, image.id)).toMatchObject({ issues: [{ code: `${kind}_unavailable` }] });
    const denied = await show(other, otherThread.id);
    expect(denied).toMatchObject({ issues: [{ code: `${kind}_unavailable` }] });
    expect(denied).toEqual(await show(other, otherThread.id, crypto.randomUUID()));
    const path = `/api/artifacts/${file.id}/content?inline=1`;
    const content = await app.request(path, { headers: asUser(userId) });
    expect(content.status).toBe(200);
    expect(content.headers.get("content-type")).toBe(mediaType);
    expect(content.headers.get("content-disposition")).toMatch(/^inline;/);
    expect(Buffer.from(await content.arrayBuffer())).toEqual(bytes);
    const hidden = await app.request(path, { headers: asUser(other) });
    expect(hidden.status).toBe(404);
    expect(await hidden.json()).toEqual({ error: "not_found" });
  });

  test("only resolves supported page media from the owner's bot thread", async () => {
    const other = await seedActor(handle.db);
    actors.push(other);
    const otherBot = await createBot(handle.db, { userId: other, name: "Other bot" });
    const [thread, sibling, foreign] = await Promise.all([
      createThread(handle.db, { userId, botId }),
      createThread(handle.db, { userId, botId }),
      createThread(handle.db, { userId: other, botId: otherBot.id }),
    ]);
    const runFor = ({ id }: typeof thread) => createRun(handle.db, { threadId: id });
    const earlierRun = await runFor(thread);
    const [run, siblingRun, foreignRun] = await Promise.all([runFor(thread), runFor(sibling), runFor(foreign)]);
    const file = (sourceThread: typeof thread, sourceRunId: string, name: string, bytes: Uint8Array) =>
      createArtifactVersion(handle.db, store, {
        userId: sourceThread.userId, botId: sourceThread.botId, channelId: null, name, operationKey: crypto.randomUUID(),
        source: { threadId: sourceThread.id, runId: sourceRunId, toolCallId: crypto.randomUUID() },
        bytes: (async function* () { yield bytes; })(),
      });
    const [photo, audio, siblingPhoto, foreignPhoto, text] = await Promise.all([
      file(thread, earlierRun.id, "photo.png", png), file(thread, run.id, "sound.mp3", Buffer.from("ID3test")),
      file(sibling, siblingRun.id, "sibling.png", png), file(foreign, foreignRun.id, "foreign.png", png),
      file(thread, run.id, "notes.txt", report),
    ]);
    const html = `<audio controls src="artifact:${audio.id}"></audio>` + [photo, siblingPhoto, foreignPhoto, text, photo]
      .map(({ id }) => `<img src="artifact:${id.toUpperCase()}">`).join("");
    const ui = createUiShowRun({ db: handle.db, userId, threadId: thread.id, botName: "Writer",
      pages: { store, botId, threadId: thread.id, runId: run.id, signal: new AbortController().signal, maxBytes: 1024 * 1024 },
    });
    const toolCallId = crypto.randomUUID();
    const anchorMessageId = crypto.randomUUID();
    const args = { title: "Media", summary: "A page with media.", html };
    ui.begin(toolCallId, JSON.stringify(args));
    const { surfaceId } = UiShowResultSchema.parse(await ui.renderHtml(toolCallId, anchorMessageId, args));
    const staged = ui.take(toolCallId, true)!;
    await appendMessages(handle.db, { userId, threadId: thread.id, parentId: null, createdAt: new Date(), artifact: staged.artifact!,
      messages: [{ id: anchorMessageId, role: "assistant", content: { text: "", surfaces: [HtmlPageSurfaceSchema.parse(staged.frame.content)] } }],
    });
    const path = `/api/threads/${thread.id}/surfaces/${surfaceId}`;
    const loaded = await app.request(path, { headers: asUser(userId) });
    expect(loaded.status).toBe(200);
    expect(ThreadSurfaceBodySchema.parse(await loaded.json())).toMatchObject({ html, mediaArtifactIds: [audio.id, photo.id] });
    const hidden = await app.request(path, { headers: asUser(other) });
    expect(hidden.status).toBe(404);
    expect(await hidden.json()).toEqual({ error: "not_found" });
  });
});

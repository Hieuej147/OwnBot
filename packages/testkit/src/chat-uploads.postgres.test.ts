import { mkdtemp, readdir, rm } from "node:fs/promises";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { and, eq } from "drizzle-orm";
import { migrate } from "drizzle-orm/postgres-js/migrator";
import { afterAll, afterEach, beforeAll, beforeEach, describe, expect, test } from "vitest";
import type { ArtifactStore } from "@ownbot/adapter-kit";
import { FakeSandboxProvider, LocalArtifactStore } from "@ownbot/adapters";
import { DEFAULT_MEMBER_FILE_MAX_BYTES, AttachmentSchema, CHAT_UPLOAD_NAME_HEADER, ThreadHistoryResponseSchema } from "@ownbot/contracts";
import {
  artifacts, auditEvents, bots, createBot, createDb, createRun, createThread, deleteUsersByIds, dispatchChatQueue, getChatReadPosition,
  getThreadForUser, hostBotGrants, listExpiredChatUploads, loadExecutionIntent, loadMessages, loadThreadEvents,
  removePendingChatUpload, stageBackgroundJob, transitionRun, type DatabaseHandle,
} from "@ownbot/db";
import { createScratchDatabase, migrationsFolder, type ScratchDatabase } from "@ownbot/db/migration-test-db";
import { admitRun } from "@ownbot/runner/executor/admit-run.ts";
import type { RunMessage } from "@ownbot/runner/executor/agent-runtime.ts";
import { createSandboxLifecycle } from "@ownbot/runner/sandbox/lifecycle.ts";
import { createApp } from "@ownbot/server";
import { createArtifactService } from "../../../apps/server/src/services/artifacts.ts";
import { asUser, createAgentHarness, postRun, runBody, seedActor, signInAs } from "./harness.ts";

function gate() {
  let open!: () => void;
  const wait = new Promise<void>((resolve) => { open = resolve; });
  return { wait, open };
}

describe.skipIf(process.env.VERIFY_DATABASE !== "1")("chat uploads", () => {
  // One test names a host owner, which changes who may use a bot in the whole database.
  let scratch: ScratchDatabase;
  let handle: DatabaseHandle;
  let store: LocalArtifactStore;
  let root: string;
  let userId: string;
  let botId: string;
  let app: ReturnType<typeof createApp>;
  let actors: string[];

  beforeAll(async () => {
    scratch = await createScratchDatabase();
    await migrate(scratch.handle.db, { migrationsFolder });
  });
  afterAll(async () => { await scratch?.drop(); });

  beforeEach(async () => {
    handle = createDb(scratch.url);
    userId = await seedActor(handle.db);
    actors = [userId];
    botId = (await createBot(handle.db, { userId, name: "Writer", provider: "claude", busyMessageMode: "steer" })).id;
    root = await mkdtemp(join(tmpdir(), "ownbot-chat-uploads-"));
    store = await LocalArtifactStore.open(root, 0);
    app = createApp({ db: handle.db, artifactStore: store, durable: true });
  });

  afterEach(async () => {
    try { await deleteUsersByIds(handle.db, actors); }
    finally { await handle.close(); await rm(root, { recursive: true, force: true }); }
  });

  const path = (uploadId: string, bot = botId) => `/api/artifacts/uploads/${bot}/${uploadId}`;
  const ownRows = () => handle.db.select().from(artifacts).where(eq(artifacts.userId, userId));
  const blobs = async () => (await readdir(root)).includes(userId) ? readdir(join(root, userId)) : [];

  function upload(uploadId: string, input: { body?: BodyInit; name?: string; type?: string; length?: string; signal?: AbortSignal; actor?: string } = {}) {
    return app.request(path(uploadId), {
      method: "PUT", headers: { ...asUser(input.actor ?? userId), "content-type": input.type ?? "text/plain",
        [CHAT_UPLOAD_NAME_HEADER]: encodeURIComponent(input.name ?? "notes.txt"),
        ...(input.length === undefined ? {} : { "content-length": input.length }) },
      body: input.body ?? "sample", signal: input.signal,
      ...(input.body instanceof ReadableStream ? { duplex: "half" } : {}),
    });
  }

  const discard = (uploadId: string, actor = userId) => app.request(path(uploadId), { method: "DELETE", headers: asUser(actor) });
  const parse = async (response: Response) => {
    expect(response.status).toBe(200);
    return AttachmentSchema.parse(await response.json());
  };

  test("lets an invited member upload to a granted bot and masks foreign files and operations", async () => {
    const member = await seedActor(handle.db);
    actors.push(member);
    await signInAs(handle.db, userId, "owner");
    const id = crypto.randomUUID();
    const hidden = await upload(id, { actor: member });
    expect(hidden.status).toBe(404);
    expect(await hidden.json()).toEqual({ error: "not_found" });
    await handle.db.insert(hostBotGrants).values({ userId: member, botId });
    const memberFile = await parse(await upload(id, { actor: member }));
    const ownerFile = await parse(await upload(id));
    expect(memberFile.artifactId).not.toBe(ownerFile.artifactId);
    const foreign = await app.request(`/api/artifacts/${memberFile.artifactId}`, { headers: asUser(userId) });
    expect(foreign.status).toBe(404);
    expect(await foreign.json()).toEqual({ error: "not_found" });
    expect((await discard(id, member)).status).toBe(204);
    expect((await discard(id, member)).status).toBe(404);
    expect(await ownRows()).toHaveLength(1);
  });

  test("the member upload cap uses the actor, even on an owner's granted bot", async () => {
    const member = await seedActor(handle.db);
    actors.push(member);
    await signInAs(handle.db, userId, "owner");
    await handle.db.insert(hostBotGrants).values({ userId: member, botId });
    const service = createArtifactService(handle.db, store, 32, 4);
    const request = () => ({
      encodedName: "sample.txt", contentType: "text/plain", contentLength: "6",
      signal: new AbortController().signal, body: new Response("sample").body,
    });
    await expect(service.upload(member, botId, crypto.randomUUID(), request())).rejects.toMatchObject({ code: "too_large" });
    await expect(service.upload(userId, botId, crypto.randomUUID(), request())).resolves.toMatchObject({ sizeBytes: 6 });
    await expect(service.uploadConfig(member)).resolves.toEqual({ maxBytes: 4 });
    await expect(service.uploadConfig(userId)).resolves.toEqual({ maxBytes: 32 });
  });

  test("replays an upload and keeps same-name uploads independently removable", async () => {
    const id = crypto.randomUUID();
    const replies = await Promise.all([upload(id), upload(id)]);
    const [first, replay] = await Promise.all(replies.map(parse));
    expect(replay).toEqual(first);
    const separate = await parse(await upload(crypto.randomUUID()));
    expect(separate.artifactId).not.toBe(first!.artifactId);
    expect(await blobs()).toHaveLength(2);
    expect((await discard(id)).status).toBe(204);
    expect(await ownRows()).toMatchObject([{ id: separate.artifactId }]);
    expect(await blobs()).toHaveLength(1);
  });

  test.each([
    ["résumé.PDF", "application/octet-stream", "%PDF-1.7\n", "application/pdf"],
    ["photo.heic", "image/heic", "fixture image bytes", "application/octet-stream"],
    ["Makefile", "application/x-makefile", "all:\n", "application/octet-stream"],
  ] as const)("accepts %s and serves bytes with the server-selected content type", async (name, type, body, mediaType) => {
    const file = await parse(await upload(crypto.randomUUID(), { name, type, body }));
    expect(file).toMatchObject({ name, mediaType, sizeBytes: Buffer.byteLength(body) });
    const download = await app.request(`/api/artifacts/${file.artifactId}/content?inline=1`, { headers: asUser(userId) });
    expect(download.status).toBe(200);
    expect(download.headers.get("content-type")).toBe(mediaType);
    expect(download.headers.get("content-disposition")).toMatch(/^attachment;/);
    expect(await download.text()).toBe(body);
  });

  test("rejects invalid names and signatures and enforces the limit while streaming", async () => {
    for (const input of [
      { name: "../notes.txt" }, { name: "photo.png", type: "image/png" }, { name: "notes.pdf", type: "application/octet-stream" },
    ]) expect((await upload(crypto.randomUUID(), input)).status).toBe(400);
    for (const length of [undefined, "1"]) {
      const chunk = new Uint8Array(1024 * 1024).fill(65);
      let chunks = 0;
      const body = new ReadableStream<Uint8Array>({
        pull(controller) {
          if (chunks++ <= DEFAULT_MEMBER_FILE_MAX_BYTES / chunk.length) controller.enqueue(chunk);
          else controller.close();
        },
      });
      expect((await upload(crypto.randomUUID(), { length, body })).status).toBe(413);
    }
    expect(await ownRows()).toEqual([]);
    expect(await blobs()).toEqual([]);
  });

  test("limits concurrent uploads and removes an aborted upload", async () => {
    const entered = gate();
    const resume = gate();
    let active = 0;
    const controlled: ArtifactStore = {
      put: async (input) => {
        if (++active === 4) entered.open();
        await resume.wait;
        return store.put(input);
      },
      get: store.get.bind(store), remove: store.remove.bind(store), removeUser: store.removeUser.bind(store),
    };
    app = createApp({ db: handle.db, artifactStore: controlled });
    const abort = new AbortController();
    const uploads = Array.from({ length: 4 }, () => upload(crypto.randomUUID(), { signal: abort.signal }));
    try {
      await entered.wait;
      expect((await upload(crypto.randomUUID())).status).toBe(429);
    } finally {
      abort.abort();
      resume.open();
      await Promise.allSettled(uploads);
    }
    expect(await ownRows()).toEqual([]);
    expect(await blobs()).toEqual([]);
  });

  test("removes the staged blob if the bot disappears before the row is written", async () => {
    const staged = gate();
    const resume = gate();
    const controlled: ArtifactStore = {
      put: async (input) => {
        const result = await store.put(input);
        staged.open();
        await resume.wait;
        return result;
      },
      get: store.get.bind(store), remove: store.remove.bind(store), removeUser: store.removeUser.bind(store),
    };
    app = createApp({ db: handle.db, artifactStore: controlled });
    const response = upload(crypto.randomUUID());
    try {
      await staged.wait;
      await handle.db.delete(bots).where(and(eq(bots.id, botId), eq(bots.userId, userId)));
    } finally { resume.open(); }
    expect((await response).status).toBe(404);
    expect(await ownRows()).toEqual([]);
    expect(await blobs()).toEqual([]);
  });

  test("admits a file-only message with stored metadata and a title, while keeping read state unchanged", async () => {
    const uploadId = crypto.randomUUID();
    const file = await parse(await upload(uploadId));
    const thread = await createThread(handle.db, { userId, botId });
    const scope = { threadId: thread.id, userId, runId: crypto.randomUUID() };
    const messageId = crypto.randomUUID();
    const body = runBody({ ...scope, messages: [{ id: messageId, role: "user", content: "" }] });
    const submit = (id: string) => postRun(app, { userId, botId, body: JSON.stringify({
      ...JSON.parse(body), forwardedProps: { runConfig: { artifactIds: [id] } },
    }) });
    for (const id of ["malformed", crypto.randomUUID()]) {
      const hidden = await submit(id);
      expect(hidden.status).toBe(404);
      expect(await hidden.json()).toEqual({ error: "not_found" });
    }
    expect(await loadMessages(handle.db, scope)).toEqual([]);
    const response = await submit(file.artifactId);
    expect(response.status).toBe(200);
    await response.body?.cancel();
    expect(await loadExecutionIntent(handle.db, scope)).toMatchObject({
      userMessages: [{ id: messageId, text: "", attachments: [file] }],
    });
    expect((await loadThreadEvents(handle.db, scope))[0]?.payload).toMatchObject({
      input: { messages: [{ id: messageId, attachments: [file] }] },
    });
    expect(await getThreadForUser(handle.db, scope)).toMatchObject({ title: "notes.txt" });
    expect(await getChatReadPosition(handle.db, scope)).toMatchObject({ readPosition: { unread: false } });
    expect((await discard(uploadId)).status).toBe(404);
    expect(await listExpiredChatUploads(handle.db, new Date(Date.now() + 60_000))).not.toContainEqual({ id: file.artifactId, userId });
  });

  test("holds queued files through edits and dispatch and expires only unused uploads", async () => {
    const uploadId = crypto.randomUUID();
    const file = await parse(await upload(uploadId));
    const unused = await parse(await upload(crypto.randomUUID()));
    const thread = await createThread(handle.db, { userId, botId });
    const run = await createRun(handle.db, { threadId: thread.id, status: "running" });
    const scope = { userId, threadId: thread.id };
    const queue = `/api/threads/${thread.id}/queue`;
    const messageId = crypto.randomUUID();
    const request = (url: string, method: string, data?: unknown) => app.request(url, {
      method, headers: { ...asUser(userId), "content-type": "application/json" }, body: JSON.stringify(data),
    });
    const queued = await request(queue, "POST", { messageId, text: "", artifactIds: [file.artifactId] });
    expect(queued.status).toBe(202);
    expect(await queued.json()).toEqual({ status: "queued" });
    expect((await request(`${queue}/${messageId}/steer`, "POST")).status).toBe(409);
    expect((await discard(uploadId)).status).toBe(404);
    expect((await request(`${queue}/${messageId}`, "PATCH", { text: "Read this file" })).status).toBe(200);
    const history = await app.request(`/api/threads/${thread.id}/messages`, { headers: asUser(userId) });
    expect(ThreadHistoryResponseSchema.parse(await history.json()).queue).toMatchObject([{ id: messageId, attachments: [file] }]);
    const old = await listExpiredChatUploads(handle.db, new Date(Date.now() + 60_000));
    expect(old.filter((entry) => entry.userId === userId)).toEqual([{ id: unused.artifactId, userId }]);
    expect(await removePendingChatUpload(handle.db, { id: unused.artifactId, userId }, (blob) => store.remove(blob))).toBe(true);

    await transitionRun(handle.db, { threadId: thread.id, runId: run.id, from: ["running"], to: "completed" });
    const receipt = await stageBackgroundJob(handle.db, { job: { name: "chat.queue", payload: scope }, availableAt: new Date() });
    const runId = crypto.randomUUID();
    await dispatchChatQueue(handle.db, scope, receipt, async (tx, { bot, thread: current, messages }) => {
      await admitRun(tx, { actorId: userId, bot, thread: current, runId, userMessages: messages, webChat: true }, { fromChatQueue: true });
      return runId;
    });
    expect(await loadExecutionIntent(handle.db, { ...scope, runId })).toMatchObject({
      userMessages: [{ id: messageId, text: "Read this file", attachments: [file] }],
    });
    expect(await loadMessages(handle.db, scope)).toMatchObject([{ id: messageId, content: { attachments: [file] } }]);
    expect(await ownRows()).toMatchObject([{ id: file.artifactId, pendingChatUpload: false }]);
  });

  test.each([false, true])("describes direct file delivery to the local runtime (computer: %s)", async (computer) => {
    botId = (await createBot(handle.db, { userId, name: "Local fixture", provider: null })).id;
    const file = await parse(await upload(crypto.randomUUID()));
    const thread = await createThread(handle.db, { userId, botId });
    const provider = new FakeSandboxProvider();
    const sandbox = computer ? createSandboxLifecycle({ db: handle.db, provider, deployment: "chat-upload-test", egressCeiling: new Set() }) : undefined;
    const harness = createAgentHarness({ database: handle, artifactStore: store, sandbox });
    try {
      const message = { id: crypto.randomUUID(), role: "user", content: "" };
      const body = JSON.parse(runBody({ threadId: thread.id, messages: [message] }));
      const response = await postRun(harness.app, { userId, botId, body: JSON.stringify({
        ...body, forwardedProps: { runConfig: { artifactIds: [file.artifactId] } },
      }) });
      expect(response.status).toBe(200);
      const frames = (await response.text()).split("\n").filter((line) => line.startsWith("data: "))
        .map((line) => JSON.parse(line.slice(6)));
      const reply = frames.filter(({ type }) => type === "TEXT_MESSAGE_CONTENT").map(({ delta }) => delta).join("");
      expect(reply).toContain("notes.txt");
      if (computer) {
        const filePath = `attachments/${file.artifactId.slice(0, 8)}/notes.txt`;
        expect(reply).toContain(`copied to "${filePath}"`);
        expect(Buffer.from(provider.binaryFiles(botId).get(filePath)!)).toEqual(Buffer.from("sample"));
        const decisions = await handle.db.select().from(auditEvents).where(and(
          eq(auditEvents.userId, userId), eq(auditEvents.threadId, thread.id), eq(auditEvents.action, "receive_attachments")));
        expect(decisions).toContainEqual(expect.objectContaining({ decision: "allow", carriedOut: true }));
      } else {
        expect(reply).toContain("could not be delivered: this bot has no computer");
        const replay = await postRun(harness.app, { userId, botId, body: runBody({ threadId: thread.id, messages: [message] }) });
        expect(replay.status).toBe(200);
        expect(await replay.text()).toContain("TEXT_MESSAGE_CONTENT");
        const stored = await loadMessages(handle.db, { userId, threadId: thread.id });
        expect(stored.filter(({ role }) => role === "user")).toMatchObject([{ id: message.id, content: { attachments: [file] } }]);
      }
    } finally { await harness.close(); }
  });

  test.each([false, true])("sends remote parts without a workspace transfer (sandbox configured: %s)", async (computer) => {
    botId = (await createBot(handle.db, { userId, name: "Remote fixture", provider: null,
      runtimeKind: "agui_remote", runtimeEndpointUrl: "https://agent.example/agent" })).id;
    const small = await parse(await upload(crypto.randomUUID()));
    const big = await parse(await upload(crypto.randomUUID(), { name: "large.txt", body: "x".repeat(4 * 1024 * 1024 + 1) }));
    const thread = await createThread(handle.db, { userId, botId });
    const provider = new FakeSandboxProvider();
    const sandbox = computer ? createSandboxLifecycle({ db: handle.db, provider, deployment: "chat-upload-test", egressCeiling: new Set() }) : undefined;
    let turn: RunMessage | undefined;
    const harness = createAgentHarness({ database: handle, artifactStore: store, sandbox, remoteRuntime: () => ({
      async run(input, push) {
        turn = input.messages.find((message) => message.role === "user");
        await push({ type: "RUN_FINISHED", threadId: input.threadId, runId: input.runId } as Parameters<typeof push>[0]);
      },
    }) });
    try {
      const body = JSON.parse(runBody({ threadId: thread.id, messages: [{ id: crypto.randomUUID(), role: "user", content: "" }] }));
      const response = await postRun(harness.app, { userId, botId, body: JSON.stringify({
        ...body, forwardedProps: { runConfig: { artifactIds: [small.artifactId, big.artifactId] } },
      }) });
      expect(response.status).toBe(200);
      await response.text();
      expect(turn?.remoteAttachments).toEqual([{ type: "document", source: { type: "data", value: "c2FtcGxl", mimeType: "text/plain" } }]);
      expect(turn?.text).toContain("included with this message");
      expect(turn?.text).toContain("the file is unavailable or exceeds the agent’s transfer limit");
      expect(turn?.text).not.toContain("copied to");
      expect(provider.calls).toEqual([]);
    } finally { await harness.close(); }
  });
});

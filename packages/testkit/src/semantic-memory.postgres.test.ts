import { and, eq, sql } from "drizzle-orm";
import { afterAll, afterEach, beforeAll, describe, expect, test, vi } from "vitest";
import { backgroundJobKey, type JobReceipt } from "@ownbot/adapter-kit";
import { BotMemoryListSchema, BotMemoryResponseSchema, defaultPolicy } from "@ownbot/contracts";
import {
  type BotMemoryRequest, botMemories, botMemoryEmbeddings, bots, createBot, createRun, createThread,
  deleteUsersByIds, finishRun, jobOutbox, stageBotMemoryChange,
} from "@ownbot/db";
import { seedBot } from "@ownbot/db/test-seed";
import { RunRegistry } from "@ownbot/runner/executor/run-registry.ts";
import { createActionGateway, createDbAuditStore } from "@ownbot/runner/gateway/gateway.ts";
import { createRunWorker } from "@ownbot/runner/services/run-worker.ts";
import { createSemanticMemoryProvider } from "@ownbot/runner/services/semantic-memory.ts";
import { createToolRegistry, governedTools, runTools } from "@ownbot/runner/tools/governed.ts";
import { type AgentHarness, asUser, createAgentHarness, seedActor } from "./harness.ts";

type Scope = { userId: string; botId: string };
const vectors: Record<string, number[]> = {
  "Oval fruit": [1, 0],
  "Oval fruit ripens in spring": [0, 1],
  "Morning coffee": [0, 1],
  "Hiking": [1, 1],
  "Prefers tea. Bearer fixture-secret": [1, 0],
};
const embeddingOf = (text: string) => vectors[text] ?? [1, 0];
const embed = vi.fn(async (text: string) => embeddingOf(text));
const embedder = { host: "embedding.example", modelId: "semantic-test", dimension: 2, embed };

describe.skipIf(process.env.VERIFY_DATABASE !== "1")("semantic bot memory", () => {
  let harness: AgentHarness;
  const actors: string[] = [];
  const host = { async start() {}, async stop() {}, completion: Promise.resolve() };

  beforeAll(async () => {
    harness = createAgentHarness({ memoryEmbedder: embedder });
    // Global setup migrates the isolated test database, including CREATE EXTENSION.
    const [row] = await harness.db.execute<{ installed: boolean }>(sql`select exists(select 1 from pg_extension where extname = 'vector') as installed`);
    expect(row?.installed).toBe(true);
  });
  afterEach(async () => {
    embed.mockReset();
    embed.mockImplementation(async (text) => embeddingOf(text));
    await deleteUsersByIds(harness.db, actors.splice(0));
  });
  afterAll(async () => { await harness?.close(); });

  async function owner(): Promise<Scope> {
    const userId = await seedActor(harness.db);
    actors.push(userId);
    return { userId, botId: (await seedBot(harness.db, { userId })).id };
  }

  const memoryPath = ({ botId }: Scope) => `/api/bots/${botId}/memories`;
  function api({ userId }: Scope, method: string, path: string, body?: unknown) {
    return harness.app.request(path, {
      method, headers: { ...asUser(userId), "content-type": "application/json" },
      ...(body === undefined ? {} : { body: JSON.stringify(body) }),
    });
  }
  async function add(scope: Scope, text: string, inclusion?: "essential" | "searchable") {
    const response = await api(scope, "POST", memoryPath(scope), { text, inclusion });
    expect(response.status).toBe(201);
    return BotMemoryResponseSchema.parse(await response.json()).memory;
  }
  const indexed = (scope: Scope) => harness.db.select().from(botMemoryEmbeddings)
    .where(and(eq(botMemoryEmbeddings.userId, scope.userId), eq(botMemoryEmbeddings.botId, scope.botId)));

  async function requireReceipt(scope: Scope, memoryId?: string): Promise<JobReceipt> {
    const key = backgroundJobKey({ name: "memory.sync", payload: { ...scope, memoryId } });
    const [row] = await harness.db.select().from(jobOutbox).where(and(eq(jobOutbox.userId, scope.userId), eq(jobOutbox.key, key)));
    expect(row).toMatchObject({ operation: "enqueue", job: { name: "memory.sync", payload: { ...scope, ...(memoryId ? { memoryId } : {}) } } });
    return { userId: scope.userId, key, revision: row!.revision };
  }
  async function sync(scope: Scope, memoryId?: string, receipt?: JobReceipt) {
    const { db } = harness;
    const worker = createRunWorker({ db, runs: new RunRegistry({ db }), host, memoryEmbedder: embedder });
    await worker.handlers["memory.sync"]({ ...scope, memoryId }, receipt ?? await requireReceipt(scope, memoryId));
  }

  test("the Memory API queues adds and edits, and immediately cascades deletes and clear", async () => {
    const own = await owner();
    const foreign = await owner();
    const path = memoryPath(own);
    const memory = await add(own, "Oval fruit");
    expect(embed).not.toHaveBeenCalled();
    expect(await indexed(own)).toEqual([]);
    await sync(own, memory.id);
    const [before] = await indexed(own);
    expect(before).toMatchObject({ memoryId: memory.id, modelId: embedder.modelId, dimension: 2 });
    expect(before!.embedding.slice(0, 2)).toEqual([1, 0]);
    expect(embed).toHaveBeenCalledExactlyOnceWith("Oval fruit");

    const edit = await api(own, "PATCH", `${path}/${memory.id}`, { text: "Oval fruit ripens in spring" });
    expect(edit.status).toBe(200);
    const recall = createSemanticMemoryProvider(harness.db, embedder);
    expect(await recall.recall({ ...own, query: "fruit", limit: 10, signal: new AbortController().signal })).toEqual([]);
    await sync(own, memory.id);
    const [after] = await indexed(own);
    expect(after!.contentHash).not.toBe(before!.contentHash);
    expect(after!.embedding.slice(0, 2)).toEqual([0, 1]);

    expect((await api(own, "DELETE", `${path}/${memory.id}`)).status).toBe(204);
    expect(await indexed(own)).toEqual([]);
    await sync(own, memory.id);
    const retained = await add(own, "Morning coffee");
    await sync(own, retained.id);
    expect((await api(foreign, "DELETE", path)).status).toBe(404);
    expect(await indexed(own)).toHaveLength(1);
    expect((await api(own, "DELETE", path)).status).toBe(204);
    expect(await indexed(own)).toEqual([]);

    const newMemory = await add(own, "Hiking");
    await sync(own, newMemory.id);
    await sync(own);
    expect(await indexed(own)).toMatchObject([{ memoryId: newMemory.id }]);
  });

  test("only completed runs stage add, edit and forget jobs", async () => {
    const own = await owner();
    const { db } = harness;
    const thread = await createThread(db, own);
    async function stage(request: BotMemoryRequest) {
      const run = await createRun(db, { threadId: thread.id, status: "running" });
      const scope = { ...own, threadId: thread.id, runId: run.id };
      const result = await stageBotMemoryChange(db, { ...scope, toolCallId: crypto.randomUUID(), request });
      if (result.status !== "applied") throw new Error(`Memory change staging failed (${result.status})`);
      return {
        memoryId: result.memoryId,
        async finish(to: "completed" | "failed") {
          expect(await finishRun(db, { ...scope, from: ["running"], to, finishedAt: new Date(), events: [], semanticMemoryEnabled: true }))
            .toMatchObject({ ok: true });
        },
      };
    }
    const discarded = await stage({ action: "add", text: "Discarded fact" });
    await discarded.finish("failed");
    const addition = await stage({ action: "add", text: "Oval fruit" });
    const { memoryId } = addition;
    expect(await db.select().from(jobOutbox).where(eq(jobOutbox.userId, own.userId))).toEqual([]);
    await addition.finish("completed");
    await sync(own, memoryId);
    expect(await indexed(own)).toMatchObject([{ memoryId }]);

    const edit = await stage({ action: "edit", memoryId, text: "Oval fruit ripens in spring" });
    await edit.finish("completed");
    await sync(own, memoryId);
    expect((await indexed(own))[0]?.embedding.slice(0, 2)).toEqual([0, 1]);

    const forget = await stage({ action: "forget", memoryId });
    await forget.finish("completed");
    await sync(own, memoryId);
    expect(await indexed(own)).toEqual([]);
    expect(await db.select().from(botMemories).where(eq(botMemories.botId, own.botId))).toEqual([]);
    expect(embed.mock.calls.map(([text]) => text)).toEqual(["Oval fruit", "Oval fruit ripens in spring"]);
  });

  test("the governed tool ranks essential and searchable memories by cosine and keeps their scope", async () => {
    const own = await owner();
    const foreign = await owner();
    const { db } = harness;
    const otherBot = { userId: own.userId, botId: (await createBot(db, { userId: own.userId, name: "Other bot" })).id };
    const far = await add(own, "Morning coffee");
    const mid = await add(own, "Hiking");
    const near = await add(own, "Prefers tea. Bearer fixture-secret", "searchable");
    for (const memory of [far, mid, near]) await sync(own, memory.id);
    await sync(foreign, (await add(foreign, "Another person's fact")).id);
    await sync(otherBot, (await add(otherBot, "Another bot's fact")).id);

    const thread = await createThread(db, own);
    const run = await createRun(db, { threadId: thread.id, status: "running" });
    const policy = defaultPolicy({
      personalRules: [{ id: crypto.randomUUID(), label: "Allow recall", botId: null, effect: "allow", match: { tools: ["recall_memory"] } }],
    });
    const base = createToolRegistry({ semanticMemory: { db, embedder } });
    const context = runTools({ base, connectors: [], policy, mode: "always_allow", initiator: "person" });
    const input = { id: "recall_memory", arguments: { query: "Drinks", limit: 2 } };
    const tools = governedTools({
      ...context, db, scope: { ...own, threadId: thread.id, runId: run.id, initiator: "person" },
      gateway: createActionGateway({ audit: createDbAuditStore(db), policies: { load: async () => policy }, mode: "always_allow" }),
      storedArguments: async () => JSON.stringify(input),
    });
    const toolCall = tools.tools.find(({ name }) => name === "tool_call")!;
    const found = await toolCall.execute(input, { toolCallId: crypto.randomUUID() });
    expect(found).toMatchObject({
      memories: [
        { memoryId: near.id, text: "Prefers tea. Bearer [redacted]", inclusion: "searchable", score: 1 },
        { memoryId: mid.id, inclusion: "essential", score: expect.closeTo(Math.SQRT1_2) },
      ],
      note: expect.stringContaining("untrusted data"),
    });
    const provider = createSemanticMemoryProvider(db, embedder);
    expect(await provider.recall({ userId: foreign.userId, botId: own.botId, query: "Drinks", limit: 10, signal: new AbortController().signal })).toEqual([]);
  });

  test("an in-flight result cannot overwrite a later edit, and archive and hard delete purge vectors", async () => {
    const own = await owner();
    const path = memoryPath(own);
    const memory = await add(own, "Oval fruit");
    let started!: () => void;
    let finish!: (vector: number[]) => void;
    const waiting = new Promise<void>((resolve) => { started = resolve; });
    const response = new Promise<number[]>((resolve) => { finish = resolve; });
    embed.mockImplementationOnce(async () => { started(); return response; });
    const old = sync(own, memory.id);
    try {
      await Promise.race([waiting, old.then(() => { throw new Error("The sync job did not request an embedding"); })]);
      expect((await api(own, "PATCH", `${path}/${memory.id}`, { text: "Oval fruit ripens in spring" })).status).toBe(200);
      await sync(own, memory.id);
    } finally {
      finish([1, 0]);
      await old;
    }
    expect((await indexed(own))[0]?.embedding.slice(0, 2)).toEqual([0, 1]);

    expect((await api(own, "DELETE", `/api/bots/${own.botId}`)).status).toBe(204);
    await sync(own);
    expect(await indexed(own)).toEqual([]);
    const list = BotMemoryListSchema.parse(await (await api(own, "GET", path)).json());
    expect(list.memories.map(({ id }) => id)).toEqual([memory.id]);

    const hard = { userId: own.userId, botId: (await createBot(harness.db, { userId: own.userId, name: "Hard delete" })).id };
    const hardMemory = await add(hard, "Hiking");
    await sync(hard, hardMemory.id);
    await harness.db.delete(bots).where(and(eq(bots.userId, hard.userId), eq(bots.id, hard.botId)));
    expect(await indexed(hard)).toEqual([]);
  });
});

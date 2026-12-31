import { EventType } from "@ag-ui/core";
import { and, eq } from "drizzle-orm";
import { afterEach, beforeEach, describe, expect, onTestFinished, test, vi } from "vitest";
import { FakeArtifactStore, FakeSandboxProvider } from "@ownbot/adapters";
import { type Attachment, type BackgroundJob, backgroundJobKey, ChannelHistorySchema, ThreadHistoryResponseSchema } from "@ownbot/contracts";
import { addChannelMember, artifacts, botDeliveries, channelMessages, channelTasks, claimRunLease, createBot, createChannel, createDb, createRun, createThread, deleteUsersByIds, insertPolicyRule, jobOutbox, type DatabaseHandle } from "@ownbot/db";
import { RunRegistry } from "@ownbot/runner/executor/run-registry.ts";
import { createActionGateway, createDbAuditStore, createDbPolicySource } from "@ownbot/runner/gateway/gateway.ts";
import { createSandboxLifecycle } from "@ownbot/runner/sandbox/lifecycle.ts";
import { createRunWorker } from "@ownbot/runner/services/run-worker.ts";
import { createToolRegistry, governedTools } from "@ownbot/runner/tools/governed.ts";
import { createApp } from "@ownbot/server";
import { asUser, getMessages, seedActor } from "./harness.ts";

describe.skipIf(process.env.VERIFY_DATABASE !== "1")("governed file attachments between bots", () => {
  let handle: DatabaseHandle;
  let userId: string;
  let senderId: string;
  let recipients: string[];
  let actors: string[];
  let provider: FakeSandboxProvider;
  let store: FakeArtifactStore;
  let sandbox: ReturnType<typeof createSandboxLifecycle>;
  let app: ReturnType<typeof createApp>;
  const name = "report.md";
  const bytes = Buffer.from("# Review\nRésumé\n");

  beforeEach(async () => {
    handle = createDb();
    const { db } = handle;
    userId = await seedActor(db);
    actors = [userId];
    senderId = (await createBot(db, { userId, name: "Writer" })).id;
    recipients = await Promise.all(["One", "Two"].map(async (recipient) => (await createBot(db, { userId, name: recipient })).id));
    provider = new FakeSandboxProvider();
    store = new FakeArtifactStore();
    sandbox = createSandboxLifecycle({ db, provider, deployment: "attachment-test", egressCeiling: new Set() });
    await provider.writeFileBytes({ id: "", botId: senderId, generation: 1, kind: "fake", providerRef: `fake-${senderId}`, fresh: true }, {
      path: name, sizeBytes: bytes.length, bytes: (async function* () { yield bytes; })(),
    });
    app = createApp({ db, artifactStore: store });
  });
  afterEach(async () => {
    try { await deleteUsersByIds(handle.db, actors); }
    finally { await handle.close(); }
  });
  const attachmentStorage = () => ({ store, sandbox, maxBytes: 1024 });
  const artifactRows = () => handle.db.select().from(artifacts).where(eq(artifacts.userId, userId));
  async function tool(name: "send_message" | "send_to_channel", args: object) {
    const { db } = handle;
    const { id: threadId } = await createThread(db, { userId, botId: senderId });
    const { id: runId } = await createRun(db, { threadId });
    const lease = await claimRunLease(db, { userId, threadId, runId, owner: crypto.randomUUID(), durationMs: 60_000 });
    if (!lease || typeof lease !== "object") throw new Error("Missing sender lease");
    await insertPolicyRule(db, { userId, botId: senderId, effect: "allow", match: { tools: [name] }, label: "Allow the send" });
    const gateway = createActionGateway({ audit: createDbAuditStore(db, lease), policies: createDbPolicySource(db) });
    const tools = governedTools({ db, gateway, lease, scope: { userId, threadId, runId, botId: senderId, initiator: "person" },
      registry: createToolRegistry({ sandbox, attachments: attachmentStorage() }), storedArguments: async () => JSON.stringify(args) });
    return () => tools.tools.find((entry) => entry.name === name)!.execute(args, { toolCallId: "attachment-call" });
  }

  async function receipt(job: BackgroundJob) {
    const [row] = await handle.db.select().from(jobOutbox).where(and(eq(jobOutbox.userId, userId), eq(jobOutbox.key, backgroundJobKey(job))));
    if (!row) throw new Error(`Missing ${job.name} job`);
    return { userId, key: row.key, revision: row.revision };
  }

  function worker() {
    const prompts: string[] = [];
    const { db } = handle;
    const { handlers } = createRunWorker({
      db, attachmentStorage: attachmentStorage(), runs: new RunRegistry({ db }),
      host: { async start() {}, async stop() {}, completion: Promise.resolve() },
      runtime: { async run(input, sink) {
        prompts.push(input.messages.at(-1)!.text);
        await sink({ type: EventType.RUN_FINISHED, threadId: input.threadId, runId: input.runId });
      } },
    });
    return { handlers, prompts };
  }

  function assertDelivered(attachment: Attachment, botId: string, prompt: string) {
    const path = `attachments/${attachment.artifactId.slice(0, 8)}/${name}`;
    expect(Buffer.from(provider.binaryFiles(botId).get(path)!)).toEqual(bytes);
    // The artifact ID lets the bot show the file in a visual (Image, Video, Model3D) without guessing.
    expect(prompt).toContain(`${name}" (text/markdown, ${bytes.length} bytes, artifactId ${attachment.artifactId}), copied to "${path}"`);
  }

  // Under "rules" only the default rules allow the copy into the recipient's computer.
  test.each(["always_allow", "rules"])("stores private attachments in history and gives the recipient the bytes before its turn (%s)", async (mode) => {
    vi.stubEnv("TOOL_POLICY_MODE", mode);
    onTestFinished(() => { vi.unstubAllEnvs(); });
    const send = await tool("send_message", { recipientAgentIds: [recipients[0]], text: "Read this report", paths: [name] });
    const sent = await send();
    expect(await send()).toEqual(sent);
    const [file] = await artifactRows();
    const deliveries = await handle.db.select().from(botDeliveries).where(eq(botDeliveries.userId, userId));
    expect(deliveries).toHaveLength(1);
    expect(file).toMatchObject({ botId: senderId, channelId: null, name, sourceToolCallId: "attachment-call" });
    expect(await artifactRows()).toHaveLength(1);
    expect(provider.calls.filter(({ method }) => method === "readFileBytes")).toHaveLength(1);
    const delivery = deliveries[0]!;
    const { handlers, prompts } = worker();
    const payload = { userId, deliveryId: delivery.id };
    await handlers["bot.delivery"](payload, await receipt({ name: "bot.delivery", payload }));
    const [admitted] = await handle.db.select().from(botDeliveries).where(and(eq(botDeliveries.userId, userId), eq(botDeliveries.id, delivery.id)));
    const run = { userId, threadId: delivery.recipientThreadId, runId: admitted!.recipientRunId! };
    await handlers["run.continue"](run, await receipt({ name: "run.continue", payload: run }));
    const history = ThreadHistoryResponseSchema.parse(await (await getMessages(app, run)).json());
    expect(history.messages[0]?.attachments).toEqual([{ artifactId: file!.id, name, mediaType: "text/markdown", sizeBytes: bytes.length }]);
    assertDelivered(history.messages[0]!.attachments![0]!, recipients[0]!, prompts[0]!);
    const other = await seedActor(handle.db);
    actors.push(other);
    expect((await app.request(`/api/artifacts/${file!.id}/content`, { headers: asUser(other) })).status).toBe(404);
  });

  test("stores group attachments once and gives every routed member the bytes and prompt", async () => {
    const { db } = handle;
    const { id: channelId } = await createChannel(db, { userId, name: "Review" });
    for (const botId of recipients) await addChannelMember(db, { userId, channelId, botId });
    const send = await tool("send_to_channel", { channelId, recipientAgentIds: recipients, text: "Read this report", paths: [name] });
    const first = await send();
    expect(await send()).toMatchObject({ messageId: (first as { messageId: string }).messageId });
    const saved = await db.select().from(channelMessages).where(eq(channelMessages.userId, userId));
    expect(saved).toHaveLength(1);
    const rows = await artifactRows();
    expect(rows).toHaveLength(1);
    expect(rows[0]).toMatchObject({ channelId, botId: senderId });
    const response = await app.request(`/api/channels/${channelId}/messages`, { headers: asUser(userId) });
    const history = ChannelHistorySchema.parse(await response.json());
    expect(history.messages[0]?.attachments).toEqual(saved[0]!.attachments);
    const tasks = await db.select().from(channelTasks).where(eq(channelTasks.userId, userId));
    expect(tasks.map(({ recipientBotId }) => recipientBotId).sort()).toEqual([...recipients].sort());
    const { handlers, prompts } = worker();
    for (const task of tasks) {
      const payload = { userId, taskId: task.id };
      await handlers["channel.task"](payload, await receipt({ name: "channel.task", payload }));
      const [admitted] = await db.select().from(channelTasks).where(and(eq(channelTasks.userId, userId), eq(channelTasks.id, task.id)));
      const run = { userId, threadId: admitted!.executionThreadId!, runId: admitted!.runId! };
      await handlers["run.continue"](run, await receipt({ name: "run.continue", payload: run }));
      assertDelivered(saved[0]!.attachments![0]!, task.recipientBotId, prompts.at(-1)!);
    }
  });

  test.each(["../escape.md", "/report.md", "missing.md"])("refuses %s without posting or keeping an earlier attachment", async (path) => {
    const send = await tool("send_message", { recipientAgentIds: [recipients[0]], text: "Read this report", paths: [name, path] });
    await expect(send()).rejects.toMatchObject({ code: "refused", message: expect.stringContaining(path) });
    expect(await handle.db.select().from(botDeliveries).where(eq(botDeliveries.userId, userId))).toEqual([]);
    expect(await artifactRows()).toEqual([]);
  });
});

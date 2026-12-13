import { type SQL, eq, sql } from "drizzle-orm";
import { migrate } from "drizzle-orm/postgres-js/migrator";
import { afterEach, beforeEach, describe, expect, test } from "vitest";
import type { QueueBotMessage, RunLease } from "@ownbot/contracts";
import {
  archiveBot,
  archiveThread,
  botDeliveries,
  botInboxes,
  claimRunLease,
  createBot,
  createDb,
  createRun,
  createThread,
  deleteThread,
  deleteUsersByIds,
  ensureLocalBotInbox,
  getBotDeliveryForThread,
  getThreadForUser,
  jobOutbox,
  loadMessages,
  loadThreadEvents,
  queueBotDelivery,
  readBotDeliveryReceipt,
  recordEffect,
  requestRunStop,
  transitionEffect,
  type DatabaseHandle,
} from "./index.ts";
import { applyMigrationsBefore, createScratchDatabase, migrationsFolder } from "./migration-test-db.ts";
import { seedDevUser } from "./test-seed.ts";

/** A tool effect written in the old schema: recordEffect reads thread columns added by later migrations. */
async function oldEffect(db: { execute: (query: SQL) => Promise<unknown> }, input: {
  userId: string; botId: string; threadId: string; runId: string; toolCallId: string; tool: string; intent: string;
  argsFingerprint: string; status: string; decidedAuditId: string;
}): Promise<{ id: string }> {
  const rows = await db.execute(sql`insert into external_effects
    (user_id, bot_id, thread_id, run_id, tool_call_id, tool, intent, args_fingerprint, status, decided_audit_id)
    values (${input.userId}, ${input.botId}, ${input.threadId}, ${input.runId}, ${input.toolCallId}, ${input.tool},
      ${input.intent}, ${input.argsFingerprint}, ${input.status}, ${input.decidedAuditId}) returning id`) as Array<{ id: string }>;
  return rows[0]!;
}

/** A thread written in the old schema: createThread writes columns added by later migrations. */
async function oldThread(db: { execute: (query: SQL) => Promise<unknown> }, userId: string, botId: string, title: string | null = null): Promise<{ id: string }> {
  const id = crypto.randomUUID();
  await db.execute(title === null
    ? sql`insert into threads (id, user_id, bot_id) values (${id}, ${userId}, ${botId})`
    : sql`insert into threads (id, user_id, bot_id, title, title_source) values (${id}, ${userId}, ${botId}, ${title}, 'user')`);
  return { id };
}

const argsFingerprint = "a".repeat(64);

describe.skipIf(process.env.VERIFY_DATABASE !== "1")("private bot mailbox persistence", () => {
  let handle: DatabaseHandle;
  let userId: string;
  let otherUserId: string;
  let senderId: string;
  let recipientId: string;
  let sourceId: string;

  beforeEach(async () => {
    handle = createDb();
    userId = crypto.randomUUID();
    otherUserId = crypto.randomUUID();
    for (const id of [userId, otherUserId]) await seedDevUser(handle.db, { id, email: `${id}@example.com` });
    senderId = (await createBot(handle.db, { userId, name: "Sender" })).id;
    recipientId = (await createBot(handle.db, { userId, name: "Recipient" })).id;
    sourceId = (await createThread(handle.db, { userId, botId: senderId })).id;
  });

  afterEach(async () => {
    try { await deleteUsersByIds(handle.db, [userId, otherUserId]); }
    finally { await handle.close(); }
  });

  const ensure = (botId = recipientId) => ensureLocalBotInbox(handle.db, { userId, botId });
  const message = (botId = recipientId): QueueBotMessage => ({ recipientAgentIds: [botId], text: "  Please review this.  " });

  async function startRun(threadId = sourceId): Promise<RunLease> {
    const runId = crypto.randomUUID();
    await createRun(handle.db, { id: runId, threadId, status: "queued" });
    const lease = await claimRunLease(handle.db, { userId, threadId, runId, owner: crypto.randomUUID(), durationMs: 60_000 });
    if (typeof lease !== "object" || !lease) throw new Error("Test run did not acquire a lease");
    return lease;
  }

  async function effect(lease: RunLease, botId = senderId, options: { proposedRunId?: string; tool?: string } = {}) {
    const { effect } = await recordEffect(handle.db, {
      userId, botId, threadId: lease.threadId, runId: options.proposedRunId ?? lease.runId,
      toolCallId: crypto.randomUUID(), tool: options.tool ?? "send_message", intent: "write",
      argsFingerprint, decidedAuditId: crypto.randomUUID(), status: options.proposedRunId ? "intended" : "executing",
    });
    if (options.proposedRunId) {
      expect(await transitionEffect(handle.db, {
        userId, threadId: lease.threadId, effectId: effect.id, to: "approved",
      })).toMatchObject({ ok: true });
      expect(await transitionEffect(handle.db, {
        userId, threadId: lease.threadId, effectId: effect.id, to: "executing", executedRunId: lease.runId,
      })).toMatchObject({ ok: true });
    }
    return { lease, effectId: effect.id, argsFingerprint };
  }

  test("concurrent callers share a dedicated inbox without taking over an existing chat", async () => {
    const older = await createThread(handle.db, { userId, botId: recipientId, title: "Existing chat" });
    const [first, second] = await Promise.all([ensure(), ensure()]);
    expect(first?.id).toBeTruthy();
    expect(second?.id).toBe(first?.id);
    expect(first?.id).not.toBe(older.id);
    const scope = { userId, threadId: first!.id };
    expect(await archiveThread(handle.db, scope)).toBeUndefined();
    expect(await deleteThread(handle.db, scope)).toBe(false);
    expect(await getThreadForUser(handle.db, scope)).toMatchObject({ archivedAt: null });
    expect(await archiveThread(handle.db, { userId, threadId: older.id })).toMatchObject({ archivedAt: expect.any(Date) });
  });

  test("rolls back the delivery with its caller, then recovers a stable receipt on a new connection", async () => {
    const inbox = (await ensure())!;
    const data = { ...await effect(await startRun()), message: { ...message(), expectsReply: false } };
    const scope = { userId, threadId: sourceId, ...data };
    await expect(handle.db.transaction(async (tx) => {
      expect(await queueBotDelivery(tx, data)).toMatchObject({ ok: true });
      throw new Error("Roll back delivery");
    })).rejects.toThrow("Roll back delivery");
    expect(await readBotDeliveryReceipt(handle.db, scope)).toBeUndefined();

    const committed = await handle.db.transaction((tx) => queueBotDelivery(tx, data));
    if (!committed.ok) throw new Error(`Delivery failed: ${committed.reason}`);
    expect(committed.receipt).toMatchObject({ status: "queued", deliveries: [{ threadId: inbox.id }] });
    expect(await getBotDeliveryForThread(handle.db, { userId, threadId: inbox.id, messageId: committed.receipt.deliveries[0]!.messageId })).toMatchObject({
      senderBotId: senderId, senderName: "Sender", sourceThreadId: sourceId, text: "Please review this.", expectsReply: false,
    });
    expect(await loadThreadEvents(handle.db, { userId, threadId: inbox.id })).toEqual([
      expect.objectContaining({ type: "ownbot.thread_reply", seq: 1,
        payload: { kind: "delivery", id: committed.receipt.deliveries[0]!.messageId } }),
    ]);
    expect(await getThreadForUser(handle.db, { userId, threadId: inbox.id })).toMatchObject({ headMessageId: null });
    await transitionEffect(handle.db, { userId, threadId: sourceId, effectId: data.effectId, to: "uncertain" });
    expect(await requestRunStop(handle.db, { userId, threadId: sourceId, runId: data.lease.runId })).toBe("requested");

    const fresh = createDb();
    try {
      expect(await readBotDeliveryReceipt(fresh.db, scope)).toEqual(committed.receipt);
      expect(await readBotDeliveryReceipt(fresh.db, { ...scope, argsFingerprint: "b".repeat(64) })).toBeUndefined();
      expect(await readBotDeliveryReceipt(fresh.db, { ...scope, userId: otherUserId })).toBeUndefined();
      expect(await readBotDeliveryReceipt(fresh.db, { ...scope, threadId: inbox.id })).toBeUndefined();
      expect(await getBotDeliveryForThread(fresh.db, {
        userId: otherUserId, threadId: inbox.id, messageId: committed.receipt.deliveries[0]!.messageId,
      })).toBeUndefined();
    } finally {
      await fresh.close();
    }
  });

  test("concurrent retries commit once and refuse changed arguments under the same effect", async () => {
    await ensure();
    const data = { ...await effect(await startRun()), message: message() };
    const queue = (input = data) => handle.db.transaction((tx) => queueBotDelivery(tx, input));
    const [first, second] = await Promise.all([queue(), queue()]);
    expect(first).toMatchObject({ ok: true });
    expect(second).toEqual(first);
    expect(await queue({ ...data, argsFingerprint: "b".repeat(64) })).toEqual({ ok: false, reason: "fingerprint_mismatch" });
    expect(await queue({ ...data, message: { ...data.message, text: "Changed message" } })).toEqual({ ok: false, reason: "fingerprint_mismatch" });
    const rows = await handle.db.select().from(botDeliveries).where(eq(botDeliveries.userId, userId));
    expect(rows).toHaveLength(1);
    expect(rows[0]?.expectsReply).toBe(true);
  });

  test("reciprocal sends share thread lock order and commit independently", async () => {
    const first = (await ensure(senderId))!;
    const second = (await ensure())!;
    const forward = { ...await effect(await startRun(first.id)), message: message() };
    const back = { ...await effect(await startRun(second.id), recipientId), message: message(senderId) };
    const results = await Promise.all([forward, back].map((data) => handle.db.transaction((tx) => queueBotDelivery(tx, data))));
    expect(results).toMatchObject([{ ok: true, receipt: { deliveries: [{ threadId: second.id }] } }, { ok: true, receipt: { deliveries: [{ threadId: first.id }] } }]);
  });

  test("refuses foreign, self and archived recipients without creating a delivery; a remote bot has an inbox like any bot", async () => {
    const foreign = await createBot(handle.db, { userId: otherUserId, name: "Foreign" });
    const remote = await createBot(handle.db, { userId, name: "Remote", runtimeKind: "agui_remote", runtimeEndpointUrl: "https://example.test/agent" });
    await ensureLocalBotInbox(handle.db, { userId: otherUserId, botId: foreign.id });
    await ensure(senderId);
    await ensure();
    await archiveBot(handle.db, { userId, botId: recipientId });
    const data = await effect(await startRun());
    for (const botId of [foreign.id, senderId, recipientId]) {
      await expect(handle.db.transaction((tx) => queueBotDelivery(tx, { ...data, message: message(botId) })))
        .resolves.toEqual({ ok: false, reason: "unavailable" });
    }
    await expect(ensure(foreign.id)).resolves.toBeUndefined();
    await expect(ensure(recipientId)).resolves.toBeUndefined();
    expect(await handle.db.select().from(botDeliveries).where(eq(botDeliveries.userId, userId))).toEqual([]);
    await expect(ensure(remote.id)).resolves.toBeDefined();
  });

  test("requires a current lease and an executing send_message effect for its source run", async () => {
    await ensure();
    const lease = await startRun();
    const data = { ...await effect(lease), message: message() };
    const queue = (input = data) => handle.db.transaction((tx) => queueBotDelivery(tx, input));
    await expect(queue({ ...data, lease: { ...lease, fence: lease.fence + 1 } })).resolves.toEqual({ ok: false, reason: "source_not_active" });
    await expect(queue({ ...data, effectId: (await effect(lease, senderId, { tool: "other_tool" })).effectId }))
      .resolves.toEqual({ ok: false, reason: "invalid_effect" });
    expect(await requestRunStop(handle.db, { userId, threadId: sourceId, runId: lease.runId })).toBe("requested");
    await expect(queue()).resolves.toEqual({ ok: false, reason: "source_not_active" });
    expect(await handle.db.select().from(botDeliveries).where(eq(botDeliveries.userId, userId))).toEqual([]);
  });

  test("uses the stable original effect on approval resume and purges both mailbox tables with the account", async () => {
    await ensure();
    const proposed = await createRun(handle.db, { threadId: sourceId, status: "completed" });
    const lease = await startRun();
    const data = { ...await effect(lease, senderId, { proposedRunId: proposed.id }), message: message() };
    expect(await handle.db.transaction((tx) => queueBotDelivery(tx, data))).toMatchObject({ ok: true });
    const [delivery] = await handle.db.select().from(botDeliveries).where(eq(botDeliveries.userId, userId));
    expect(delivery).toMatchObject({ sourceRunId: lease.runId, originEffectId: data.effectId });
    await deleteUsersByIds(handle.db, [userId]);
    expect(await handle.db.select().from(botInboxes).where(eq(botInboxes.userId, userId))).toEqual([]);
    expect(await handle.db.select().from(botDeliveries).where(eq(botDeliveries.userId, userId))).toEqual([]);
  });

  test("the database refuses a cross-owner destination or source effect even for direct writes", async () => {
    await ensure();
    const otherBot = await createBot(handle.db, { userId: otherUserId, name: "Other bot" });
    const otherThread = await createThread(handle.db, { userId: otherUserId, botId: otherBot.id });
    await expect(handle.db.insert(botInboxes).values({ userId, botId: otherBot.id, threadId: otherThread.id }))
      .rejects.toMatchObject({ cause: { code: "23503", constraint_name: "bot_inbox_thread_scope_fk" } });
    const data = { ...await effect(await startRun()), message: message() };
    expect(await handle.db.transaction((tx) => queueBotDelivery(tx, data))).toMatchObject({ ok: true });
    const [row] = await handle.db.select().from(botDeliveries).where(eq(botDeliveries.userId, userId));
    const { id, ...values } = row!;
    const freshEffect = (await effect(data.lease)).effectId;
    await expect(handle.db.insert(botDeliveries).values({ ...values, originEffectId: freshEffect, recipientBotId: otherBot.id, recipientThreadId: otherThread.id }))
      .rejects.toMatchObject({ cause: { code: "23503", constraint_name: "bot_delivery_recipient_thread_scope_fk" } });
    const otherRun = await createRun(handle.db, { threadId: otherThread.id, status: "completed" });
    const { effect: foreignEffect } = await recordEffect(handle.db, {
      userId: otherUserId, threadId: otherThread.id, botId: otherBot.id, runId: otherRun.id,
      toolCallId: crypto.randomUUID(), tool: "send_message", intent: "write", argsFingerprint,
      decidedAuditId: crypto.randomUUID(), status: "executing",
    });
    await expect(handle.db.insert(botDeliveries).values({ ...values, originEffectId: foreignEffect.id }))
      .rejects.toMatchObject({ cause: { code: "23503", constraint_name: "bot_delivery_effect_scope_fk" } });
    expect(await handle.db.select({ id: botDeliveries.id }).from(botDeliveries).where(eq(botDeliveries.userId, userId))).toEqual([{ id }]);
  });
});

test.skipIf(process.env.VERIFY_DATABASE !== "1")("mailbox migrations preserve existing chats, messages and tool effects", async () => {
  const scratch = await createScratchDatabase();
  try {
    const { db } = scratch.handle;
    await applyMigrationsBefore(scratch.handle, 76);
    const userId = crypto.randomUUID();
    // Seed using the schema at migration 0075.
    await db.execute(sql`insert into users (id, email) values (${userId}, ${`${userId}@example.com`})`);
    const botId = crypto.randomUUID();
    await db.execute(sql`insert into bots (id, user_id, name) values (${botId}, ${userId}, 'Existing bot')`);
    const thread = await oldThread(db, userId, botId, "Existing chat");
    const scope = { userId, threadId: thread.id };
    const previous = { id: "previous", role: "user" as const, content: { text: "Existing history" } };
    // The old messages shape: appendMessages writes columns added by later migrations.
    await db.execute(sql`insert into messages (thread_id, id, parent_id, role, content) values (${thread.id}, ${previous.id}, null, 'user', ${JSON.stringify(previous.content)}::jsonb)`);
    await db.execute(sql`update threads set head_message_id = ${previous.id} where id = ${thread.id}`);
    const runId = crypto.randomUUID();
    await db.execute(sql`insert into runs (id, thread_id, status) values (${runId}, ${thread.id}, 'completed')`);
    const call = {
      ...scope, botId, runId, toolCallId: "existing-effect", tool: "schedule_create", intent: "write" as const,
      argsFingerprint, decidedAuditId: crypto.randomUUID(), status: "executing" as const,
    };
    const original = await oldEffect(db, call);

    await migrate(db, { migrationsFolder });
    expect(await db.select().from(botInboxes)).toEqual([]);
    expect(await db.select().from(botDeliveries)).toEqual([]);
    expect(await getThreadForUser(db, scope)).toMatchObject({ title: "Existing chat", headMessageId: previous.id });
    expect(await loadMessages(db, scope)).toMatchObject([previous]);
    expect(await recordEffect(db, call)).toMatchObject({ status: "existing", effect: { id: original.id } });
  } finally {
    await scratch.drop();
  }
});

test.skipIf(process.env.VERIFY_DATABASE !== "1")("dispatch migrations stage a pending C01 delivery without changing the inbox head", async () => {
  const scratch = await createScratchDatabase();
  try {
    const { db } = scratch.handle;
    await applyMigrationsBefore(scratch.handle, 78);
    const userId = crypto.randomUUID();
    await db.execute(sql`insert into users (id, email) values (${userId}, ${`${userId}@example.com`})`);
    const senderId = crypto.randomUUID();
    const recipientId = crypto.randomUUID();
    await db.execute(sql`insert into bots (id, user_id, name) values
      (${senderId}, ${userId}, 'Sender'), (${recipientId}, ${userId}, 'Recipient')`);
    const source = await oldThread(db, userId, senderId);
    // Seed the pre-dispatch inbox directly. The current inbox helper selects CLI bots.
    const inbox = await oldThread(db, userId, recipientId, "Bot inbox");
    await db.execute(sql`insert into bot_inboxes (user_id, bot_id, thread_id) values (${userId}, ${recipientId}, ${inbox.id})`);
    const runId = crypto.randomUUID();
    // The pre-dispatch runs table did not have the provenance column.
    await db.execute(sql`insert into runs (id, thread_id, status) values (${runId}, ${source.id}, 'completed')`);
    const effect = await oldEffect(db, {
      userId, threadId: source.id, botId: senderId, runId, toolCallId: "mailbox-v1",
      tool: "send_message", intent: "write", argsFingerprint, decidedAuditId: crypto.randomUUID(), status: "executing",
    });
    const deliveryId = crypto.randomUUID();
    await db.execute(sql`
      insert into bot_deliveries (
        id, user_id, sender_bot_id, sender_name, source_thread_id, source_run_id, recipient_bot_id, recipient_thread_id,
        origin_effect_id, args_fingerprint, text, expects_reply
      ) values (
        ${deliveryId}, ${userId}, ${senderId}, 'Sender', ${source.id}, ${runId}, ${recipientId}, ${inbox.id},
        ${effect.id}, ${argsFingerprint}, 'Existing delivery', true
      )`);

    await migrate(db, { migrationsFolder });

    expect(await getBotDeliveryForThread(db, { userId, threadId: inbox.id, messageId: deliveryId })).toMatchObject({
      status: "queued", recipientRunId: null, recipientMessageId: null,
    });
    expect(await db.select().from(jobOutbox).where(eq(jobOutbox.userId, userId))).toMatchObject([{
      operation: "enqueue", key: `${userId}:bot.delivery:${deliveryId}`, revision: 1,
      job: { name: "bot.delivery", payload: { userId, deliveryId } },
    }]);
    expect(await getThreadForUser(db, { userId, threadId: inbox.id })).toMatchObject({ headMessageId: null });
  } finally { await scratch.drop(); }
});

import { expect, onTestFinished, test } from "vitest";
import { createDb } from "../client.ts";
import { botDeliveries, messages } from "../schema.ts";
import { seedDevUser } from "../test-seed.ts";
import { ensureLocalBotInbox, interruptBotWork, listBotMailbox } from "./bot-deliveries.ts";
import { createBot } from "./bots.ts";
import { recordEffect } from "./effects.ts";
import { createRun } from "./runs.ts";
import { deleteUsersByIds } from "./users.ts";

test.skipIf(process.env.VERIFY_DATABASE !== "1")("interrupting admitted work produces one notice in the recipient mailbox", async () => {
  const { db, close } = createDb();
  const userId = crypto.randomUUID();
  onTestFinished(async () => {
    try { await deleteUsersByIds(db, [userId]); }
    finally { await close(); }
  });
  await seedDevUser(db, { id: userId, email: `${userId}@example.test` });
  const caller = await createBot(db, { userId, name: "Dispatcher" });
  const target = await createBot(db, { userId, name: "Surveyor" });
  const source = (await ensureLocalBotInbox(db, { userId, botId: caller.id }))!;
  const destination = (await ensureLocalBotInbox(db, { userId, botId: target.id }))!;
  const sourceRun = await createRun(db, { threadId: source.id });
  const recipientRun = await createRun(db, { threadId: destination.id });
  const recipientMessageId = crypto.randomUUID();
  const requestId = crypto.randomUUID();
  const argsFingerprint = "6".repeat(64);
  const record = async (tool: string) => (await recordEffect(db, {
    userId, botId: caller.id, threadId: source.id, runId: sourceRun.id, toolCallId: crypto.randomUUID(), tool,
    intent: "write", argsFingerprint, status: "executing", decidedAuditId: crypto.randomUUID(),
  })).effect.id;
  const originEffectId = await record("send_message");
  await db.insert(messages).values({
    id: recipientMessageId, threadId: destination.id, runId: recipientRun.id, role: "user", content: { text: "Survey the east lot." },
  });
  await db.insert(botDeliveries).values({
    userId, senderBotId: caller.id, senderName: caller.name, sourceThreadId: source.id, sourceRunId: sourceRun.id,
    id: requestId, recipientBotId: target.id, recipientThreadId: destination.id, recipientRunId: recipientRun.id,
    status: "admitted", recipientMessageId, originEffectId, argsFingerprint, text: "Survey the east lot.", expectsReply: true,
  });
  const reason = "The lot is closed for maintenance.";
  const input = {
    userId, callerBotId: caller.id, targetBotId: target.id, sourceThreadId: source.id, sourceRunId: sourceRun.id,
    effectId: await record("interrupt_agent"), argsFingerprint, reason,
  };
  const result = await interruptBotWork(db, input);
  expect(result).toMatchObject({ status: "done", interruptedRunId: recipientRun.id, stop: { threadId: destination.id, runId: recipientRun.id } });
  expect(await interruptBotWork(db, input)).toMatchObject({ status: "done", cancelledMessages: 0 });
  const mailbox = await listBotMailbox(db, { userId, threadId: destination.id });
  const notices = mailbox.filter((entry) => entry.deliveryId !== requestId && entry.direction === "inbound");
  expect(notices).toHaveLength(1);
  expect(notices[0]).toMatchObject({ senderBotId: caller.id, expectsReply: false, status: "queued" });
  expect(notices[0]?.text).toContain(reason);
  expect(notices[0]?.text).toContain(requestId);
});

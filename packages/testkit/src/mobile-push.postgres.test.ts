import { and, eq, sql } from "drizzle-orm";
import { afterEach, beforeEach, describe, expect, test, vi } from "vitest";
import {
  addChannelMember, appendChannelMessage, channelBotThreads, claimMobilePush, createChannel, createDb, createRun, createThread, deleteUsersByIds, hostDeviceKeys, jobOutbox, messages, mobilePushDeliveries,
  mobilePushEvents, mobilePushRegistration, mobilePushTokens, registerMobilePush, runs, settleMobilePush, stageMobilePush,
  stageRunOutcome, unregisterMobilePush, updateMobilePushDelivery, updateMobilePushSettings, type DatabaseHandle,
} from "@ownbot/db";
import { seedBot } from "@ownbot/db/test-seed";
import { seedActor } from "./harness.ts";

describe.skipIf(process.env.VERIFY_DATABASE !== "1")("mobile push", () => {
  let handle: DatabaseHandle;
  let userId: string;
  let otherId: string;

  beforeEach(async () => {
    vi.stubEnv("OWNBOT_MOBILE_PUSH_ENABLED", "true");
    handle = createDb();
    userId = await seedActor(handle.db);
    otherId = await seedActor(handle.db);
  });
  afterEach(async () => {
    vi.unstubAllEnvs();
    await deleteUsersByIds(handle.db, [userId, otherId]);
    await handle.close();
  });

  const token = () => `ExponentPushToken[${crypto.randomUUID()}]`;
  async function device(owner = userId, expiresAt = new Date(Date.now() + 60_000)) {
    const [row] = await handle.db.insert(hostDeviceKeys).values({ userId: owner, name: "Phone", keyHash: crypto.randomUUID(), expiresAt }).returning();
    return row!.id;
  }
  async function finishedRun(input: Partial<Parameters<typeof createRun>[1]> = {}) {
    const bot = await seedBot(handle.db, { userId });
    const thread = await createThread(handle.db, { userId, botId: bot.id });
    const run = await createRun(handle.db, { threadId: thread.id, status: "completed", ...input });
    await handle.db.insert(messages).values({ id: crypto.randomUUID(), threadId: thread.id, runId: run.id, role: "assistant", content: { text: "Done" } });
    return run;
  }
  const settle = (run: typeof runs.$inferSelect) => handle.db.transaction((tx) => stageRunOutcome(tx, userId, run));
  const staged = () => handle.db.select().from(mobilePushEvents).where(eq(mobilePushEvents.userId, userId));
  async function sendJob() {
    const [row] = await handle.db.select().from(jobOutbox)
      .where(and(eq(jobOutbox.userId, userId), eq(jobOutbox.operation, "enqueue"), sql`${jobOutbox.job}->>'name' = 'push.send'`));
    return row && { userId: row.userId, key: row.key, revision: row.revision };
  }

  test("stages nothing while the host has push turned off or the person has no registered phone", async () => {
    const run = await finishedRun();
    await settle(run);
    expect(await staged()).toEqual([]);
    await registerMobilePush(handle.db, userId, await device(), token());
    vi.stubEnv("OWNBOT_MOBILE_PUSH_ENABLED", "false");
    await settle(run);
    expect(await staged()).toEqual([]);
  });

  test("a registration belongs to one live device key of its own account", async () => {
    const mine = await device();
    expect(await registerMobilePush(handle.db, otherId, mine, token())).toBeUndefined();
    expect(await registerMobilePush(handle.db, userId, await device(userId, new Date(0)), token())).toBeUndefined();
    const value = token();
    const id = await registerMobilePush(handle.db, userId, mine, value);
    expect(await registerMobilePush(handle.db, userId, mine, value)).toBe(id);
    expect(await mobilePushRegistration(handle.db, otherId, mine)).toBeNull();
    expect(await updateMobilePushDelivery(handle.db, otherId, mine, id!, true)).toBeUndefined();
    expect(await updateMobilePushDelivery(handle.db, userId, await device(), id!, true)).toBeUndefined();
    expect(await updateMobilePushDelivery(handle.db, userId, mine, id!, true)).toBe(id);
    await unregisterMobilePush(handle.db, otherId, mine);
    expect(await mobilePushRegistration(handle.db, userId, mine)).toBe(id);
    await handle.db.delete(hostDeviceKeys).where(eq(hostDeviceKeys.id, mine));
    expect(await handle.db.select().from(mobilePushTokens).where(eq(mobilePushTokens.token, value))).toEqual([]);
  });

  test("a phone paired again after an offline sign-out stops alerting its earlier account", async () => {
    const value = token();
    const earlier = await device(otherId);
    await registerMobilePush(handle.db, otherId, earlier, value);
    const current = await device();
    const id = await registerMobilePush(handle.db, userId, current, value);
    expect(id).toEqual(expect.any(String));
    expect(await mobilePushRegistration(handle.db, otherId, earlier)).toBeNull();
    expect(await mobilePushRegistration(handle.db, userId, current)).toBe(id);
  });

  test("settling a run twice sends one alert, only to the account's own phones", async () => {
    const value = token();
    await registerMobilePush(handle.db, userId, await device(), value);
    await registerMobilePush(handle.db, otherId, await device(otherId), token());
    const run = await finishedRun();
    await settle(run);
    await settle(run);
    const events = await staged();
    expect(events).toMatchObject([{ threadId: run.threadId, subjectId: run.id, kind: "reply" }]);
    const receipt = (await sendJob())!;
    const scope = { userId, eventId: events[0]!.id };
    const batch = (await claimMobilePush(handle.db, scope, receipt, true))!;
    expect(batch.targets.map((target) => target.token)).toEqual([value]);
    expect(await claimMobilePush(handle.db, scope, receipt, true)).toBeUndefined();
    await settleMobilePush(handle.db, { ...scope, batchId: batch.batchId }, batch.receipt, [{ id: batch.targets[0]!.id, result: "invalid" }]);
    expect(await handle.db.select().from(mobilePushTokens).where(eq(mobilePushTokens.token, value))).toEqual([]);
    expect(await sendJob()).toBeUndefined();
  });

  test("applies each phone's kind at staging and rechecks it before a queued send", async () => {
    const phones = await Promise.all([device(), device(), device()]);
    const values = phones.map(() => token());
    const ids = await Promise.all(phones.map((phone, index) => registerMobilePush(handle.db, userId, phone, values[index]!)));
    await updateMobilePushSettings(handle.db, userId, phones[0]!, ids[0]!, { messages: false });
    await updateMobilePushSettings(handle.db, userId, phones[2]!, ids[2]!, { attention: false, routines: false });
    await settle(await finishedRun());
    const [event] = await staged();
    const deliveries = await handle.db.select({ tokenId: mobilePushDeliveries.tokenId }).from(mobilePushDeliveries)
      .where(eq(mobilePushDeliveries.eventId, event!.id));
    expect(deliveries.map(({ tokenId }) => tokenId).sort()).toEqual([ids[1], ids[2]].sort());
    await updateMobilePushSettings(handle.db, userId, phones[1]!, ids[1]!, { messages: false });
    const batch = await claimMobilePush(handle.db, { userId, eventId: event!.id }, (await sendJob())!, true);
    expect(batch?.targets.map(({ token }) => token)).toEqual([values[2]]);
  });

  test("counts an unread group once and claims the Android headless capability", async () => {
    const phone = await device();
    const registration = (await registerMobilePush(handle.db, userId, phone, token()))!;
    await updateMobilePushDelivery(handle.db, userId, phone, registration, true);
    const bot = await seedBot(handle.db, { userId });
    const thread = await createThread(handle.db, { userId, botId: bot.id });
    const group = await createChannel(handle.db, { userId, name: "Fixture group" });
    await addChannelMember(handle.db, { userId, channelId: group.id, botId: bot.id });
    const actor = { kind: "bot", userId, botId: bot.id } as const;
    await appendChannelMessage(handle.db, { channelId: group.id, actor, text: "First reply" });
    await appendChannelMessage(handle.db, { channelId: group.id, actor, text: "Another reply" });
    await handle.db.insert(channelBotThreads).values({ channelId: group.id, threadId: thread.id, botId: bot.id, userId });
    const run = await createRun(handle.db, { threadId: thread.id, status: "failed" });
    await settle(run);
    const [event] = await staged();
    const batch = await claimMobilePush(handle.db, { userId, eventId: event!.id }, (await sendJob())!, true);
    expect(batch).toMatchObject({ threadId: thread.id, groupId: group.id, subjectId: run.id, unread: 1,
      targets: [{ tokenId: registration, androidHeadless: true }] });
  });

  test("a failed reply is announced as failed, and a stopped one stays silent", async () => {
    await registerMobilePush(handle.db, userId, await device(), token());
    await settle(await finishedRun({ status: "cancelled" }));
    expect(await staged()).toEqual([]);
    const bot = await seedBot(handle.db, { userId });
    const thread = await createThread(handle.db, { userId, botId: bot.id });
    const run = await createRun(handle.db, { threadId: thread.id, status: "failed" });
    await settle(run);
    const [event] = await staged();
    expect(event).toMatchObject({ subjectId: run.id, kind: "reply" });
    const batch = await claimMobilePush(handle.db, { userId, eventId: event!.id }, (await sendJob())!, true);
    expect(batch).toMatchObject({ threadId: thread.id, kind: "reply", failed: true });
  });

  test("a run that only handles another bot's message stays silent, and its reply is announced", async () => {
    await registerMobilePush(handle.db, userId, await device(), token());
    const origin = { deliveryId: crypto.randomUUID(), senderBotId: crypto.randomUUID(), senderName: "Peer", expectsReply: false };
    await settle(await finishedRun({ initiator: "bot", botMessage: origin }));
    expect(await staged()).toEqual([]);
    await settle(await finishedRun({ initiator: "bot", botMessage: { ...origin, replyToMessageId: crypto.randomUUID() } }));
    expect(await staged()).toMatchObject([{ kind: "reply" }]);
  });

  test("a new alert removes the person's alerts older than a day", async () => {
    await registerMobilePush(handle.db, userId, await device(), token());
    const old = await finishedRun();
    await settle(old);
    await handle.db.update(mobilePushEvents).set({ createdAt: new Date(Date.now() - 25 * 60 * 60_000) }).where(eq(mobilePushEvents.userId, userId));
    const next = await finishedRun();
    await handle.db.transaction((tx) => stageMobilePush(tx, { userId, threadId: next.threadId, subjectId: next.id, kind: "reply" }));
    const events = await staged();
    expect(events.map(({ subjectId }) => subjectId)).toEqual([next.id]);
    expect(await handle.db.select({ eventId: mobilePushDeliveries.eventId }).from(mobilePushDeliveries)
      .innerJoin(mobilePushEvents, eq(mobilePushEvents.id, mobilePushDeliveries.eventId)).where(eq(mobilePushEvents.userId, userId)))
      .toEqual([{ eventId: events[0]!.id }]);
  });
});

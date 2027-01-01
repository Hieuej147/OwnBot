import { createHash, randomBytes } from "node:crypto";
import { and, eq, inArray, isNull, sql } from "drizzle-orm";
import { alias } from "drizzle-orm/pg-core";
import { migrate } from "drizzle-orm/postgres-js/migrator";
import { afterAll, beforeAll, describe, expect, onTestFinished, test, vi } from "vitest";
import { ChangeEventSchema, ChangeNotificationSchema, ChannelHistorySchema, ChannelRecordSchema, CONTEXT_COMPACTED_EVENT, type ChangeEvent } from "@ownbot/contracts";
import {
  acceptHostInvitation, ACTOR_REVOKED_CHANNEL, appendChannelMessage, appendMessages, appendRunBatch, beginRun, botAccessCondition, bots, CHANGE_CHANNEL, changePersonRole, claimRunLease,
  clearThreadContext, clearUserComputerPresence, createBot, createHostInvitation, createDb, createRun, createThread, enqueueChatMessage, ensureLocalBotInbox, finishRun, hostBotGrants, hostDeviceKeys, insertInterrupt, listThreadsForUser, pairUserComputer, renameThread, setFirstMessageTitle, setGeneratedTitle, settleInterrupt, transitionRun, loadThreadEvents,
  publishBotChanges, publishChanges, queueBotDelivery, readActorRevocation, recordEffect, removeUserComputer, revokedAccess, revokeHostInvitation, revokeHostSession, revokeUserAccess, sessions, setUserComputerState, updateHostAccess, updateThreadReadState, users, type DatabaseHandle,
} from "@ownbot/db";
import { createScratchDatabase, migrationsFolder, type ScratchDatabase } from "@ownbot/db/migration-test-db";
import { seedDevUser } from "@ownbot/db/test-seed";
import { createApp } from "@ownbot/server";
import { asUser, seedActor, signInAs } from "./harness.ts";

async function openEvents(app: ReturnType<typeof createApp>, userId: string, headers = asUser(userId)) {
  const response = await app.request("/api/events", { headers });
  expect(response.status).toBe(200);
  expect(response.headers.get("content-type")).toContain("text/event-stream");
  expect(response.headers.get("x-accel-buffering")).toBe("no");
  const reader = response.body!.getReader();
  onTestFinished(() => reader.cancel());
  const decoder = new TextDecoder();
  let buffered = "";
  async function next() {
    while (!buffered.includes("\n\n")) {
      const { value, done } = await reader.read();
      if (done) throw new Error("The change stream ended");
      buffered += decoder.decode(value, { stream: true });
    }
    const boundary = buffered.indexOf("\n\n");
    const [event, data] = buffered.slice(0, boundary).split("\n");
    buffered = buffered.slice(boundary + 2);
    return { event: event?.slice("event: ".length), data: data?.slice("data: ".length) };
  }
  expect(await next()).toEqual({ event: "ready", data: "" });
  async function frame() {
    let read = await next();
    while (read.event === "ping") read = await next();
    return read;
  }
  return Object.assign(async () => {
    const read = await frame();
    expect(read.event).toBe("changed");
    return ChangeEventSchema.parse(JSON.parse(read.data!));
  }, { frame });
}

describe.skipIf(process.env.VERIFY_DATABASE !== "1")("user change events", () => {
  let scratch: ScratchDatabase;
  let api: DatabaseHandle;
  let hostOwner: string;

  beforeAll(async () => {
    scratch = await createScratchDatabase();
    await migrate(scratch.handle.db, { migrationsFolder });
    api = createDb(scratch.url);
    hostOwner = await seedActor(scratch.handle.db);
    await signInAs(scratch.handle.db, hostOwner, "owner");
  });

  afterAll(async () => {
    try { await api?.close(); }
    finally { await scratch?.drop(); }
  });

  test("rollbacks emit nothing and a committed large audience is split into valid notifications", async () => {
    const db = scratch.handle.db;
    const userIds = Array.from({ length: 400 }, () => crypto.randomUUID());
    const marker = { topic: "channel" as const, id: crypto.randomUUID() };
    const packets: string[] = [];
    let markerReceived!: () => void;
    const done = new Promise<void>((resolve) => { markerReceived = resolve; });
    const subscription = await api.listen(CHANGE_CHANNEL, (payload) => {
      packets.push(payload);
      if (payload.includes(marker.id)) markerReceived();
    });
    onTestFinished(() => subscription.unlisten());
    const rejected = new Error("Roll back the change");
    await expect(db.transaction(async (tx) => {
      await publishChanges(tx, [{ userIds: [userIds[0]!], change: { topic: "channel", id: crypto.randomUUID() } }]);
      throw rejected;
    })).rejects.toBe(rejected);
    await db.transaction((tx) => publishChanges(tx, [
      { userIds, change: { topic: "bots" } },
      { userIds: [userIds[0]!], change: marker },
    ]));
    await done;
    expect(packets.every((packet) => Buffer.byteLength(packet) < 8_000)).toBe(true);
    const notifications = packets.map((packet) => ChangeNotificationSchema.parse(JSON.parse(packet)));
    expect(notifications.pop()).toEqual({ userIds: [userIds[0]], change: marker });
    expect(notifications.length).toBeGreaterThan(1);
    expect(notifications.every(({ change }) => change.topic === "bots")).toBe(true);
    expect(notifications.flatMap((packet) => packet.userIds)).toEqual(userIds);
  });

  test("bot change recipients match the bot access predicate for shared, private and archived bots", async () => {
    const db = scratch.handle.db;
    const admin = await seedActor(db);
    await signInAs(db, admin, "admin");
    const granted = await seedActor(db);
    const ungranted = await seedActor(db);
    const revoked = await seedActor(db);
    const shared = await createBot(db, { userId: hostOwner, name: "Shared bot" });
    const privateBot = await createBot(db, { userId: ungranted, name: "Private bot", memberPrivate: true });
    const archived = await createBot(db, { userId: hostOwner, name: "Archived bot" });
    await db.update(bots).set({ archivedAt: new Date() }).where(eq(bots.id, archived.id));
    await db.insert(hostBotGrants).values([
      { userId: granted, botId: shared.id, level: "chat" },
      { userId: granted, botId: privateBot.id, level: "manage" },
      { userId: ungranted, botId: archived.id, level: "manage" },
      { userId: revoked, botId: shared.id, level: "manage" },
    ]);
    // Keep the revoked member's grant and role to exercise the deny record before offboarding cleanup.
    const [actor] = await db.select({ email: users.email }).from(users).where(eq(users.id, revoked));
    await db.insert(revokedAccess).values({ email: actor!.email.toLowerCase(), revokedBy: hostOwner });

    const recipient = alias(users, "change_recipient");
    const managers = [hostOwner, admin];
    async function expectRecipients(botIds: string[], expected: string[], includeArchived = false) {
      const marker = { topic: "channel" as const, id: crypto.randomUUID() };
      const actual: string[] = [];
      let markerReceived!: () => void;
      const done = new Promise<void>((resolve) => { markerReceived = resolve; });
      const subscription = await api.listen(CHANGE_CHANNEL, (payload) => {
        const { change, userIds } = ChangeNotificationSchema.parse(JSON.parse(payload));
        if (change.topic === "bots") actual.push(...userIds);
        if (change.topic === "channel" && change.id === marker.id) markerReceived();
      });
      try {
        const visible = await db.transaction(async (tx) => {
          const rows = await tx.selectDistinct({ userId: recipient.id })
            .from(bots)
            .innerJoin(recipient, botAccessCondition(recipient.id))
            .where(and(inArray(bots.id, botIds), includeArchived ? undefined : isNull(bots.archivedAt)));
          await publishBotChanges(tx, botIds, { includeArchived });
          await publishChanges(tx, [{ userIds: [hostOwner], change: marker }]);
          return rows.map(({ userId }) => userId);
        });
        await done;
        expect(visible.sort()).toEqual(expected.sort());
        expect(actual.sort()).toEqual(visible);
      } finally {
        await subscription.unlisten();
      }
    }

    await expectRecipients([shared.id], [...managers, granted]);
    await expectRecipients([privateBot.id], [ungranted]);
    await expectRecipients([archived.id], []);
    await expectRecipients([shared.id, archived.id], [...managers, granted]);
    await expectRecipients([shared.id, archived.id], [...managers, granted, ungranted], true);
  });

  test("a bot-to-bot message changes only its owner's bot list", async () => {
    const db = scratch.handle.db;
    const member = await seedActor(db);
    const sender = await createBot(db, { userId: hostOwner, name: "Shared sender" });
    const recipient = await createBot(db, { userId: hostOwner, name: "Shared recipient" });
    await db.insert(hostBotGrants).values([
      { userId: member, botId: sender.id, level: "chat" },
      { userId: member, botId: recipient.id, level: "chat" },
    ]);
    const source = await createThread(db, { userId: hostOwner, botId: sender.id });
    expect(await ensureLocalBotInbox(db, { userId: hostOwner, botId: recipient.id })).toBeTruthy();
    const runId = crypto.randomUUID();
    await createRun(db, { id: runId, threadId: source.id, status: "queued" });
    const lease = await claimRunLease(db, { userId: hostOwner, threadId: source.id, runId, owner: crypto.randomUUID(), durationMs: 60_000 });
    if (!lease || typeof lease === "string") throw new Error("Expected the worker to claim the run");
    const { effect } = await recordEffect(db, {
      userId: hostOwner, botId: sender.id, threadId: source.id, runId, toolCallId: crypto.randomUUID(), tool: "send_message",
      intent: "write", argsFingerprint: "a".repeat(64), decidedAuditId: crypto.randomUUID(), status: "executing",
    });

    const marker = { topic: "channel" as const, id: crypto.randomUUID() };
    const told: string[] = [];
    let markerReceived!: () => void;
    const done = new Promise<void>((resolve) => { markerReceived = resolve; });
    const subscription = await api.listen(CHANGE_CHANNEL, (payload) => {
      const { change, userIds } = ChangeNotificationSchema.parse(JSON.parse(payload));
      if (change.topic === "bots") told.push(...userIds);
      if (change.topic === "channel" && change.id === marker.id) markerReceived();
    });
    onTestFinished(() => subscription.unlisten());
    await db.transaction(async (tx) => {
      expect(await queueBotDelivery(tx, {
        lease, effectId: effect.id, argsFingerprint: "a".repeat(64),
        message: { recipientAgentIds: [recipient.id], text: "Please review this.", expectsReply: false },
      })).toMatchObject({ ok: true });
      await publishChanges(tx, [{ userIds: [hostOwner], change: marker }]);
    });
    await done;
    expect(told).toContain(hostOwner);
    expect(told).not.toContain(member);
  });

  /** The recipients of every change with `topic` that `act` commits, observed up to a later marker. */
  async function recipientsOf(topic: ChangeEvent["topic"], act: () => Promise<unknown>) {
    const marker = { topic: "channel" as const, id: crypto.randomUUID() };
    const told: string[] = [];
    let markerReceived!: () => void;
    const done = new Promise<void>((resolve) => { markerReceived = resolve; });
    const subscription = await api.listen(CHANGE_CHANNEL, (payload) => {
      const { change, userIds } = ChangeNotificationSchema.parse(JSON.parse(payload));
      if (change.topic === topic) told.push(...userIds);
      if (change.topic === "channel" && change.id === marker.id) markerReceived();
    });
    try {
      await act();
      await scratch.handle.db.transaction((tx) => publishChanges(tx, [{ userIds: [hostOwner], change: marker }]));
      await done;
      return told.sort();
    } finally {
      await subscription.unlisten();
    }
  }

  test("invitation changes reach the host's managers only", async () => {
    const db = scratch.handle.db;
    const admin = await seedActor(db);
    await signInAs(db, admin, "admin");
    const member = await seedActor(db);
    await signInAs(db, member, "member");
    // Admins from earlier tests in this database are managers too; the member never is.
    const managersOnly = (told: string[]) => {
      expect(told).toEqual(expect.arrayContaining([hostOwner, admin]));
      expect(told).not.toContain(member);
    };
    let invitation: Awaited<ReturnType<typeof createHostInvitation>>;
    managersOnly(await recipientsOf("invitations", async () => {
      invitation = await createHostInvitation(db, { actorId: hostOwner, role: "member", email: `${crypto.randomUUID()}@example.com` });
    }));
    managersOnly(await recipientsOf("invitations", () => revokeHostInvitation(db, { actorId: admin, id: invitation!.id })));
    const invitee = crypto.randomUUID();
    await seedDevUser(db, { id: invitee, email: `invitee-${invitee}@example.com` });
    const [person] = await db.select({ email: users.email }).from(users).where(eq(users.id, invitee));
    const accepted = await createHostInvitation(db, { actorId: hostOwner, role: "member", email: person!.email });
    const sessionId = crypto.randomUUID();
    await db.insert(sessions).values({ id: sessionId, userId: invitee, token: crypto.randomUUID(), expiresAt: new Date(Date.now() + 60_000) });
    managersOnly(await recipientsOf("invitations", async () => {
      expect(await acceptHostInvitation(db, { userId: invitee, sessionId, email: person!.email, code: accepted!.code })).toBe(true);
    }));
  });

  test("secret requests tell only the requesting user, and plain questions never do", async () => {
    const db = scratch.handle.db;
    const owner = await seedActor(db);
    const bot = await createBot(db, { userId: owner, name: "Vault bot" });
    const thread = await createThread(db, { userId: owner, botId: bot.id });
    const scope = { userId: owner, botId: bot.id, threadId: thread.id };
    const ask = async (secret: boolean) => {
      const run = await createRun(db, { threadId: thread.id, status: "running" });
      const anchor = crypto.randomUUID();
      await appendMessages(db, { userId: owner, threadId: thread.id, parentId: null, createdAt: new Date(), messages: [{ id: anchor, role: "assistant", content: { text: "Waiting" } }] });
      await transitionRun(db, { threadId: thread.id, runId: run.id, from: ["running"], to: "waiting_input" });
      return insertInterrupt(db, {
        ...scope, runId: run.id, kind: "question", reason: "question", toolCallId: null, anchorMessageId: anchor, effectId: null,
        expiresAt: new Date(Date.now() + 60_000),
        ...(secret ? { secretPrompt: { name: "sample_key", label: "Sample key", origin: "https://api.example.com", auth: { type: "bearer" as const } } } : {}),
      });
    };
    let request!: Awaited<ReturnType<typeof insertInterrupt>>;
    expect(await recipientsOf("vault-requests", async () => { request = await ask(true); })).toEqual([owner]);
    expect(await recipientsOf("vault-requests", () => settleInterrupt(db, { ...scope, interruptId: request.id, to: "cancelled", resolvedByRunId: null }))).toEqual([owner]);
    let question!: Awaited<ReturnType<typeof insertInterrupt>>;
    expect(await recipientsOf("vault-requests", async () => { question = await ask(false); })).toEqual([]);
    expect(await recipientsOf("vault-requests", () => settleInterrupt(db, { ...scope, interruptId: question.id, to: "cancelled", resolvedByRunId: null }))).toEqual([]);
  });

  test("creating and titling a chat hints its owner only", async () => {
    const db = scratch.handle.db;
    const owner = await seedActor(db);
    const bot = await createBot(db, { userId: owner, name: "Titled" });
    let chat!: Awaited<ReturnType<typeof createThread>>;
    expect(await recipientsOf("thread", async () => { chat = await createThread(db, { userId: owner, botId: bot.id }); })).toEqual([owner]);
    const scope = { threadId: chat.id, userId: owner };
    expect(await recipientsOf("thread", () => setFirstMessageTitle(db, { ...scope, title: "Xin chào" }))).toEqual([owner]);
    expect(await recipientsOf("thread", () => setGeneratedTitle(db, { ...scope, title: "Greeting" }))).toEqual([owner]);
    expect(await recipientsOf("thread", () => renameThread(db, { ...scope, title: "Renamed" }))).toEqual([owner]);
  });

  test("a member's chat with a bot they lose comes back from the delta as removed, and returns with access", async () => {
    const db = scratch.handle.db;
    const member = await seedActor(db);
    const bot = await createBot(db, { userId: hostOwner, name: "Lent" });
    const access = { actorId: hostOwner, personId: member, resourceId: bot.id, kind: "bot" as const, termsAccepted: true };
    expect(await updateHostAccess(db, { ...access, level: "chat" })).toBe("changed");
    const chat = await createThread(db, { userId: member, botId: bot.id });
    const now = async () => (await db.execute<{ now: string }>(sql`select clock_timestamp()::text as now`))[0]!.now;
    let since = await now();
    expect(await updateHostAccess(db, { ...access, level: "none" })).toBe("changed");
    expect(await listThreadsForUser(db, { userId: member, limit: 30, changedSince: since })).toMatchObject({ threads: [], removed: [chat.id] });
    since = await now();
    expect(await updateHostAccess(db, { ...access, level: "chat" })).toBe("changed");
    expect(await listThreadsForUser(db, { userId: member, limit: 30, changedSince: since })).toMatchObject({ threads: [{ id: chat.id }], removed: [] });
  });

  test("a read-state change that flips a chat's unread state also tells its owner's bot list", async () => {
    const db = scratch.handle.db;
    const owner = await seedActor(db);
    const bot = await createBot(db, { userId: owner, name: "Unread" });
    const chat = await createThread(db, { userId: owner, botId: bot.id });
    const scope = { userId: owner, threadId: chat.id };
    let marked!: Awaited<ReturnType<typeof updateThreadReadState>>;
    expect(await recipientsOf("bots", async () => { marked = await updateThreadReadState(db, scope, { action: "unread" }); })).toEqual([owner]);
    if (!marked || marked === "past_end") throw new Error("Expected a read position");
    const { seq } = marked;
    expect(marked).toMatchObject({ unread: true });
    expect(await recipientsOf("bots", () => updateThreadReadState(db, scope, { action: "read", seq }))).toEqual([owner]);
    // Already read: nothing changes, so nothing is told.
    expect(await recipientsOf("bots", () => updateThreadReadState(db, scope, { action: "read", seq }))).toEqual([]);
  });

  test("user computer changes reach only the computer's owner", async () => {
    const db = scratch.handle.db;
    const owner = await seedActor(db);
    const other = await seedActor(db);
    const [device] = await db.insert(hostDeviceKeys).values({ userId: owner, name: "Laptop", keyHash: crypto.randomUUID(), expiresAt: new Date(Date.now() + 60_000) }).returning();
    const socket = { userId: owner, deviceId: device!.id, apiInstanceId: crypto.randomUUID(), connectionId: crypto.randomUUID() };
    const hello = { type: "hello" as const, name: "Laptop", platform: "linux" as const, appVersion: "0.1.0", enabled: true };
    let computerId: string | undefined;
    expect(await recipientsOf("user-computers", async () => { computerId = await pairUserComputer(db, socket, hello); })).toEqual([owner]);
    expect(await recipientsOf("user-computers", () => setUserComputerState(db, socket, false))).toEqual([owner]);
    expect(await recipientsOf("user-computers", () => clearUserComputerPresence(db, socket))).toEqual([owner]);
    expect(await recipientsOf("user-computers", () => removeUserComputer(db, owner, computerId!))).toEqual([owner]);
    expect(other).not.toBe(owner);
  });

  test("one LISTEN delivers thread changes only to the thread owner and bot changes to the bot audience", async () => {
    const db = scratch.handle.db;
    const owner = await seedActor(db);
    const member = await seedActor(db);
    const outsider = await seedActor(db);
    const bot = await createBot(db, { userId: hostOwner, name: "Shared" });
    const access = { actorId: hostOwner, personId: member, resourceId: bot.id, kind: "bot" as const, termsAccepted: true };
    expect(await updateHostAccess(db, { ...access, personId: owner, level: "chat" })).toBe("changed");
    expect(await updateHostAccess(db, { ...access, level: "chat" })).toBe("changed");
    const thread = await createThread(db, { userId: owner, botId: bot.id });

    const listen = vi.fn(api.listen);
    const app = createApp({ db: api.db, listen });
    const [ownerNext, memberNext, outsiderNext, managerNext] = await Promise.all([
      openEvents(app, owner), openEvents(app, member), openEvents(app, outsider), openEvents(app, hostOwner),
    ]);
    expect(listen).toHaveBeenCalledTimes(2);
    const subscriptions = await Promise.all(listen.mock.results.map(({ value }) => value));
    onTestFinished(async () => { await Promise.all(subscriptions.map((subscription) => subscription.unlisten())); });

    // A later notification makes both missing and unexpected changes observable without sleeping.
    async function expectChanges(userId: string, next: () => Promise<ChangeEvent>, expected: ChangeEvent[]) {
      const marker = { topic: "channel" as const, id: crypto.randomUUID() };
      await db.transaction((tx) => publishChanges(tx, [{ userIds: [userId], change: marker }]));
      const changes = [];
      for (let change = await next(); change.topic !== "channel" || change.id !== marker.id; change = await next()) {
        changes.push(change);
      }
      expect(changes).toHaveLength(expected.length);
      expect(changes).toEqual(expect.arrayContaining(expected));
    }
    const threadChange = { topic: "thread", id: thread.id } as const;
    const botsChange = { topic: "bots" } as const;
    const botHeaders = { ...asUser(hostOwner), "content-type": "application/json" };
    const created = await app.request("/api/bots", {
      method: "POST", headers: botHeaders, body: JSON.stringify({ name: "New host bot" }),
    });
    expect(created.status).toBe(201);
    await expectChanges(hostOwner, managerNext, [botsChange]);
    await expectChanges(outsider, outsiderNext, []);
    const updated = await app.request(`/api/bots/${bot.id}`, {
      method: "PATCH", headers: botHeaders, body: JSON.stringify({ name: "Renamed shared bot" }),
    });
    expect(updated.status).toBe(200);
    await expectChanges(owner, ownerNext, [botsChange]);
    await expectChanges(member, memberNext, [botsChange]);
    await expectChanges(hostOwner, managerNext, [botsChange]);
    await expectChanges(outsider, outsiderNext, []);

    // A run's state is part of only its thread owner's bot list, so the rest of the bot audience
    // is not asked to reload theirs.
    async function expectThreadChange(withBots = false) {
      await expectChanges(owner, ownerNext, withBots ? [botsChange, threadChange] : [threadChange]);
      await expectChanges(hostOwner, managerNext, []);
      await expectChanges(member, memberNext, []);
      await expectChanges(outsider, outsiderNext, []);
    }

    const scope = { userId: owner, threadId: thread.id, runId: crypto.randomUUID() };
    const rollback = new Error("Roll back admission");
    await expect(db.transaction(async (tx) => {
      expect(await beginRun(tx, { ...scope, resume: null, fingerprint: () => null, async admission() {} })).toMatchObject({ ok: true });
      throw rollback;
    })).rejects.toBe(rollback);
    await expectChanges(owner, ownerNext, []);
    expect(await beginRun(db, { ...scope, resume: null, fingerprint: () => null, async admission() {} })).toMatchObject({ ok: true, run: { status: "queued" } });
    await expectThreadChange(true);
    const lease = await claimRunLease(db, { ...scope, owner: crypto.randomUUID(), durationMs: 60_000 });
    if (!lease || typeof lease === "string") throw new Error("Expected the worker to claim the run");
    await expectThreadChange(true);
    const userMessageId = crypto.randomUUID();
    await appendMessages(db, {
      ...scope, parentId: null, createdAt: new Date(),
      messages: [{ id: userMessageId, role: "user", content: { text: "Start" }, runId: scope.runId }],
      batch: { ...scope, lease, pending: [], project: () => [] },
      events: () => [{ runId: scope.runId, type: "RUN_STARTED", payload: { type: "RUN_STARTED", threadId: scope.threadId, runId: scope.runId } }],
    });
    await expectThreadChange();
    const messageId = crypto.randomUUID();
    for (const delta of ["First", "Second", "Third"]) {
      expect(await appendRunBatch(db, {
        ...scope, lease, project: () => [], pending: [{ type: "TEXT_MESSAGE_CONTENT", payload: { type: "TEXT_MESSAGE_CONTENT", messageId, delta } }],
      })).toMatchObject({ ok: true });
    }
    expect((await loadThreadEvents(db, scope)).map(({ type }) => type)).toEqual([
      "RUN_STARTED", "TEXT_MESSAGE_CONTENT", "TEXT_MESSAGE_CONTENT", "TEXT_MESSAGE_CONTENT",
    ]);
    await expectChanges(owner, ownerNext, []);
    expect(await appendRunBatch(db, {
      ...scope, lease, project: () => [], compaction: { state: null, rotation: false },
      pending: [{ type: "CUSTOM", payload: { type: "CUSTOM", name: CONTEXT_COMPACTED_EVENT, value: { trigger: "manual", afterMessageId: userMessageId } } }],
    })).toMatchObject({ ok: true });
    await expectThreadChange();
    expect(await enqueueChatMessage(db, { ...scope, id: crypto.randomUUID(), text: "A follow-up" })).toBe("queued");
    await expectThreadChange();
    expect(await finishRun(db, {
      ...scope, from: ["running"], to: "failed", finishedAt: new Date(),
      batch: { lease, pending: [], project: () => [] },
      events: [
        { runId: scope.runId, type: "RUN_ERROR", payload: { type: "RUN_ERROR", code: "interrupted", message: "The run failed." } },
      ],
    })).toMatchObject({ ok: true });
    await expectThreadChange(true);
    expect(await clearThreadContext(db, scope)).toMatchObject({ status: "cleared" });
    await expectThreadChange();

    // A read reaches only the reader, as a read change with its position and no content change. It flips the
    // chat to unread, so the reader's bot list (unread counts) is told too.
    const marked = await app.request(`/api/threads/${thread.id}/read-state`, {
      method: "POST", headers: { ...asUser(owner), "content-type": "application/json" }, body: JSON.stringify({ action: "unread" }),
    });
    expect(marked.status).toBe(200);
    await expectChanges(owner, ownerNext, [{ topic: "thread-read", id: thread.id, position: await marked.json() }, { topic: "bots" }]);
    await expectChanges(hostOwner, managerNext, []);
    await expectChanges(member, memberNext, []);
    await expectChanges(outsider, outsiderNext, []);

    expect(await updateHostAccess(db, { ...access, level: "none" })).toBe("changed");
    await expectChanges(owner, ownerNext, [botsChange]);
    await expectChanges(member, memberNext, [botsChange]);
    await expectChanges(hostOwner, managerNext, [botsChange]);
    await expectChanges(outsider, outsiderNext, []);
    expect((await app.request(`/api/bots/${bot.id}`, { headers: asUser(member) })).status).toBe(404);
    const runId = crypto.randomUUID();
    expect(await beginRun(db, { ...scope, runId, resume: null, fingerprint: () => null })).toMatchObject({ ok: true });
    await expectThreadChange(true);
    expect(await finishRun(db, { ...scope, runId, from: ["running"], to: "completed", finishedAt: new Date(), events: [] })).toMatchObject({ ok: true });
    await expectThreadChange(true);

    expect(await revokeUserAccess(db, { userId: member, revokedBy: hostOwner })).toBe(true);
    // The feed rechecks the credential before each write, so a revoked member gets no further changes.
    await expect(memberNext()).rejects.toThrow("The change stream ended");
    expect((await app.request("/api/events", { headers: asUser(member) })).status).toBe(401);
  });

  test.each(["sign-out", "device revocation", "role downgrade"] as const)("%s closes only the revoked credential's idle feed on another API connection", async (action) => {
    const db = scratch.handle.db;
    const userId = await seedActor(db);
    await signInAs(db, userId, "admin");
    const app = createApp({ db: api.db, listen: api.listen });
    const writer = createApp({ db });
    const key = `obd_${randomBytes(32).toString("base64url")}`;
    const [device] = await db.insert(hostDeviceKeys).values({
      userId, name: "Test device", keyHash: createHash("sha256").update(key).digest("hex"), expiresAt: new Date(Date.now() + 60_000),
    }).returning({ id: hostDeviceKeys.id });
    const browser = asUser(userId);
    const phone = { authorization: `Bearer ${key}` };
    const deviceId = action === "device revocation" ? device!.id : undefined;
    const headers = deviceId ? phone : browser;
    // The ready frames confirm both listeners are attached before the writer revokes access.
    const next = await openEvents(app, userId, headers);
    const otherDevice = await openEvents(app, userId, deviceId ? browser : phone);
    const marker = crypto.randomUUID();
    const notifications: ReturnType<typeof readActorRevocation>[] = [];
    let finish!: () => void;
    const barrier = new Promise<void>((resolve) => { finish = resolve; });
    const subscription = await api.listen(ACTOR_REVOKED_CHANNEL, (payload) => {
      if (payload === marker) finish();
      else notifications.push(readActorRevocation(payload));
    });
    onTestFinished(() => subscription.unlisten());
    if (action === "sign-out") {
      const response = await writer.request("/api/auth/sign-out", { method: "POST", headers });
      expect(response.status).toBe(200);
    } else if (deviceId) {
      expect(await revokeHostSession(db, { actorId: userId, userId, id: deviceId, kind: "device" })).toBe(true);
    } else {
      expect(await changePersonRole(db, { actorId: hostOwner, personId: userId, role: "member" })).toBe(true);
    }
    await db.execute(sql`select pg_notify(${ACTOR_REVOKED_CHANNEL}, ${marker})`);
    await barrier;
    expect(notifications).toContainEqual({ userId, feedOnly: true });
    // The person's other credential stays connected and resyncs; a revoked one ends, a downgraded one resyncs.
    expect(await otherDevice.frame()).toEqual({ event: "ready", data: "" });
    if (action === "role downgrade") expect(await next.frame()).toEqual({ event: "ready", data: "" });
    else await expect(next()).rejects.toThrow("The change stream ended");
    const reconnect = await app.request("/api/events", { headers });
    expect(reconnect.status).toBe(action === "role downgrade" ? 200 : 401);
    await reconnect.body?.cancel();
  });

  test("rejects unauthenticated streams and carries channel history changes to the channel owner", async () => {
    const db = scratch.handle.db;
    const owner = await seedActor(db);
    await signInAs(db, owner, "admin");
    const stranger = await seedActor(db);
    await signInAs(db, stranger, "admin");
    const listen = vi.fn(api.listen);
    const app = createApp({ db: api.db, listen });
    expect((await app.request("/api/events")).status).toBe(401);
    expect(listen).not.toHaveBeenCalled();
    const headers = { ...asUser(owner), "content-type": "application/json" };
    const channel = ChannelRecordSchema.parse(await (await app.request("/api/channels", {
      method: "POST", headers, body: JSON.stringify({ name: "Team" }),
    })).json());
    const other = ChannelRecordSchema.parse(await (await app.request("/api/channels", {
      method: "POST", headers: { ...asUser(stranger), "content-type": "application/json" }, body: JSON.stringify({ name: "Other team" }),
    })).json());
    const ownerNext = await openEvents(app, owner);
    const strangerNext = await openEvents(app, stranger);
    const subscriptions = await Promise.all(listen.mock.results.map(({ value }) => value));
    onTestFinished(async () => { await Promise.all(subscriptions.map((subscription) => subscription.unlisten())); });
    const post = (id: string, actor: string) => app.request(`/api/channels/${id}/messages`, {
      method: "POST", headers: { ...asUser(actor), "content-type": "application/json" }, body: JSON.stringify({ text: "A channel update" }),
    });
    expect((await post(channel.id, owner)).status).toBe(201);
    expect((await post(other.id, stranger)).status).toBe(201);
    expect(await ownerNext()).toEqual({ topic: "channel", id: channel.id });
    expect(await strangerNext()).toEqual({ topic: "channel", id: other.id });
    const history = await app.request(`/api/channels/${channel.id}/messages`, { headers });
    const [posted] = ChannelHistorySchema.parse(await history.json()).messages;
    expect(posted).toMatchObject({ text: "A channel update" });
    const read = await app.request(`/api/channels/${channel.id}/read-state`, { method: "POST", headers, body: JSON.stringify({ action: "read", seq: posted!.seq }) });
    expect(read.status).toBe(200);
    expect(await ownerNext()).toEqual({ topic: "channel-read", id: channel.id, position: await read.json() });

    expect(await changePersonRole(db, { actorId: hostOwner, personId: owner, role: "member" })).toBe(true);
    // The downgrade revokes manager access first, so the still-valid stream resyncs before the change.
    expect(await ownerNext.frame()).toEqual({ event: "ready", data: "" });
    expect(await ownerNext()).toEqual({ topic: "bots" });
    // A member keeps a private workspace, so their own channels stay theirs after losing manager access.
    expect((await app.request(`/api/channels/${channel.id}/messages`, { headers })).status).toBe(200);
    const message = await appendChannelMessage(db, { actor: { kind: "person", userId: owner }, channelId: channel.id, text: "Still visible" });
    expect(message).toBeDefined();
    expect(await ownerNext()).toEqual({ topic: "channel", id: channel.id });
    await db.transaction((tx) => publishChanges(tx, [{ userIds: [owner], change: { topic: "bots" } }]));
    expect(await ownerNext()).toEqual({ topic: "bots" });
  });
});

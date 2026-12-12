import { and, eq, inArray, isNull } from "drizzle-orm";
import { alias } from "drizzle-orm/pg-core";
import { migrate } from "drizzle-orm/postgres-js/migrator";
import { afterAll, beforeAll, describe, expect, onTestFinished, test, vi } from "vitest";
import { ChangeEventSchema, ChangeNotificationSchema, ChannelHistorySchema, ChannelRecordSchema } from "@ownbot/contracts";
import {
  appendChannelMessage, beginRun, botAccessCondition, bots, CHANGE_CHANNEL, changePersonRole, claimRunLease, createBot, createDb, createThread,
  finishRun, hostBotGrants, publishBotChanges, publishChanges, revokedAccess, revokeUserAccess, updateHostAccess, users, type DatabaseHandle,
} from "@ownbot/db";
import { createScratchDatabase, migrationsFolder, type ScratchDatabase } from "@ownbot/db/migration-test-db";
import { createApp } from "@ownbot/server";
import { asUser, seedActor, signInAs } from "./harness.ts";

async function openEvents(app: ReturnType<typeof createApp>, userId: string) {
  const response = await app.request("/api/events", { headers: asUser(userId) });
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
  return async () => {
    let frame = await next();
    while (frame.event === "ping") frame = await next();
    expect(frame.event).toBe("changed");
    return ChangeEventSchema.parse(JSON.parse(frame.data!));
  };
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
    const shared = await createBot(db, { userId: ungranted, name: "Shared bot" });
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
    await expectRecipients([privateBot.id], [...managers, ungranted]);
    await expectRecipients([archived.id], []);
    await expectRecipients([shared.id, archived.id], [...managers, granted]);
    await expectRecipients([shared.id, archived.id], [...managers, granted, ungranted], true);
  });

  test("one LISTEN fans out run activity to the owner and granted member, including the grant revocation", async () => {
    const db = scratch.handle.db;
    const owner = hostOwner;
    const member = await seedActor(db);
    const outsider = await seedActor(db);
    const bot = await createBot(db, { userId: owner, name: "Shared" });
    const thread = await createThread(db, { userId: owner, botId: bot.id });
    const access = { actorId: owner, personId: member, resourceId: bot.id, kind: "bot" as const, termsAccepted: true };
    expect(await updateHostAccess(db, { ...access, level: "chat" })).toBe("changed");

    const listen = vi.fn(api.listen);
    const app = createApp({ db: api.db, listen });
    const [ownerNext, memberNext, outsiderNext] = await Promise.all([
      openEvents(app, owner), openEvents(app, member), openEvents(app, outsider),
    ]);
    expect(listen).toHaveBeenCalledTimes(1);
    const subscription = await listen.mock.results[0]!.value;
    onTestFinished(() => subscription.unlisten());

    // A later notification for this subscriber makes absence observable without sleeping.
    async function expectNoEarlierChange(userId: string, next: () => Promise<unknown>) {
      const marker = { topic: "channel" as const, id: crypto.randomUUID() };
      await db.transaction((tx) => publishChanges(tx, [{ userIds: [userId], change: marker }]));
      expect(await next()).toEqual(marker);
    }
    async function expectSharedChange() {
      expect(await ownerNext()).toEqual({ topic: "bots" });
      expect(await memberNext()).toEqual({ topic: "bots" });
      await expectNoEarlierChange(outsider, outsiderNext);
    }

    const scope = { userId: owner, threadId: thread.id, runId: crypto.randomUUID() };
    expect(await beginRun(db, { ...scope, resume: null, fingerprint: () => null, async admission() {} })).toMatchObject({ ok: true, run: { status: "queued" } });
    await expectSharedChange();
    const lease = await claimRunLease(db, { ...scope, owner: crypto.randomUUID(), durationMs: 60_000 });
    if (!lease || typeof lease === "string") throw new Error("Expected the worker to claim the run");
    await expectSharedChange();
    expect(await finishRun(db, {
      ...scope, from: ["running"], to: "failed", finishedAt: new Date(),
      batch: { lease, pending: [], project: () => [] },
      events: [
        { runId: scope.runId, type: "RUN_ERROR", payload: { type: "RUN_ERROR", code: "interrupted", message: "The run failed." } },
      ],
    })).toMatchObject({ ok: true });
    await expectSharedChange();

    expect(await updateHostAccess(db, { ...access, level: "none" })).toBe("changed");
    await expectSharedChange();
    expect((await app.request(`/api/bots/${bot.id}`, { headers: asUser(member) })).status).toBe(404);
    const runId = crypto.randomUUID();
    expect(await beginRun(db, { ...scope, runId, resume: null, fingerprint: () => null })).toMatchObject({ ok: true });
    expect(await ownerNext()).toEqual({ topic: "bots" });
    await expectNoEarlierChange(member, memberNext);
    expect(await finishRun(db, { ...scope, runId, from: ["running"], to: "completed", finishedAt: new Date(), events: [] })).toMatchObject({ ok: true });
    expect(await ownerNext()).toEqual({ topic: "bots" });
    await expectNoEarlierChange(member, memberNext);

    expect(await revokeUserAccess(db, { userId: member, revokedBy: owner })).toBe(true);
    // The feed rechecks the credential before each write, so a revoked member gets no further changes.
    await expect(memberNext()).rejects.toThrow("The change stream ended");
    expect((await app.request("/api/events", { headers: asUser(member) })).status).toBe(401);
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
    const subscription = await listen.mock.results[0]!.value;
    onTestFinished(() => subscription.unlisten());
    const post = (id: string, actor: string) => app.request(`/api/channels/${id}/messages`, {
      method: "POST", headers: { ...asUser(actor), "content-type": "application/json" }, body: JSON.stringify({ text: "A channel update" }),
    });
    expect((await post(channel.id, owner)).status).toBe(201);
    expect((await post(other.id, stranger)).status).toBe(201);
    expect(await ownerNext()).toEqual({ topic: "channel", id: channel.id });
    expect(await strangerNext()).toEqual({ topic: "channel", id: other.id });
    const history = await app.request(`/api/channels/${channel.id}/messages`, { headers });
    expect(ChannelHistorySchema.parse(await history.json()).messages).toMatchObject([{ text: "A channel update" }]);

    expect(await changePersonRole(db, { actorId: hostOwner, personId: owner, role: "member" })).toBe(true);
    expect(await ownerNext()).toEqual({ topic: "bots" });
    expect(await ownerNext()).toEqual({ topic: "channel", id: channel.id });
    expect((await app.request(`/api/channels/${channel.id}/messages`, { headers })).status).toBe(404);
    // Background writers can still finish a channel write after the owner loses manager access.
    const message = await appendChannelMessage(db, { actor: { kind: "person", userId: owner }, channelId: channel.id, text: "No longer visible" });
    expect(message).toBeDefined();
    await db.transaction((tx) => publishChanges(tx, [{ userIds: [owner], change: { topic: "bots" } }]));
    expect(await ownerNext()).toEqual({ topic: "bots" });
  });
});

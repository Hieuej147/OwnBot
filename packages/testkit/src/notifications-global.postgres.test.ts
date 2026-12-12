import { expect, test } from "vitest";
import { NotificationListSchema } from "@ownbot/contracts";
import { createBot, createRun, createThread, deleteUsersByIds, routineNotifications } from "@ownbot/db";
import { asUser, createAgentHarness, seededBotId, seedActor } from "./harness.ts";

test.skipIf(process.env.VERIFY_DATABASE !== "1")("global notifications paginate all owned bots and keep unread counts and mutations owner-scoped", async () => {
  const harness = createAgentHarness(); const actors: string[] = [];
  try {
    const a = await seedActor(harness.db); actors.push(a);
    const b = await seedActor(harness.db); actors.push(b);
    const botA = await seededBotId(harness.app, a); const botB = await seededBotId(harness.app, b);
    const second = await createBot(harness.db, { userId: a, name: "Second" });
    const notification = async (userId: string, botId: string, index: number) => {
      const thread = await createThread(harness.db, { userId, botId });
      const run = await createRun(harness.db, { threadId: thread.id, status: "completed" });
      const [row] = await harness.db.insert(routineNotifications).values({ userId, botId, threadId: thread.id, runId: run.id, outcome: "completed", title: `Notification ${index}`, createdAt: new Date(1_800_000_000_000 + index) }).returning();
      return row!;
    };
    const own = [await notification(a, botA, 1), await notification(a, second.id, 2), await notification(a, botA, 3)];
    const foreign = await notification(b, botB, 4);
    const get = (path: string, userId = a) => harness.app.request(path, { headers: asUser(userId) });
    const firstResponse = await get("/api/notifications?limit=2"); expect(firstResponse.status).toBe(200);
    const first = NotificationListSchema.parse(await firstResponse.json());
    expect(first.notifications.map((row) => row.id)).toEqual([own[2]!.id, own[1]!.id]); expect(first.unread).toBe(3);
    const last = NotificationListSchema.parse(await (await get(`/api/notifications?limit=2&cursor=${first.nextCursor}`)).json());
    expect(last.notifications.map((row) => row.id)).toEqual([own[0]!.id]); expect(last.nextCursor).toBeNull();
    const scoped = NotificationListSchema.parse(await (await get(`/api/bots/${botA}/notifications`)).json());
    expect(scoped.notifications.map((row) => row.id)).toEqual([own[2]!.id, own[0]!.id]); expect(scoped.unread).toBe(2);
    const mark = (id: string) => harness.app.request(`/api/notifications/${id}`, { method: "PATCH", headers: { ...asUser(a), "content-type": "application/json" }, body: JSON.stringify({ read: true }) });
    expect((await mark(own[1]!.id)).status).toBe(204);
    const reloaded = NotificationListSchema.parse(await (await get("/api/notifications")).json());
    expect(reloaded.unread).toBe(2); expect(reloaded.notifications.find((row) => row.id === own[1]!.id)?.read).toBe(true);
    const onlyB = NotificationListSchema.parse(await (await get("/api/notifications", b)).json());
    expect(onlyB.notifications.map((row) => row.id)).toEqual([foreign.id]); expect(onlyB.unread).toBe(1);
    expect((await mark(foreign.id)).status).toBe(404);
    expect(NotificationListSchema.parse(await (await get(`/api/notifications?cursor=${foreign.id}`)).json()).notifications).toEqual([]);
    expect((await get("/api/notifications?cursor=bad")).status).toBe(400);
    expect((await get("/api/notifications?limit=101")).status).toBe(400);
    expect((await get("/api/notifications?userId=other")).status).toBe(400);
    expect((await harness.app.request("/api/notifications")).status).toBe(401);
  } finally { await deleteUsersByIds(harness.db, actors); await harness.close(); }
});

import { afterAll, beforeAll, describe, expect, test } from "vitest";
import { eq } from "drizzle-orm";
import { createDb, type DatabaseHandle } from "./client.ts";
import {
  archiveBot,
  createBot,
  getBotForUser,
  listBots,
  updateBot,
} from "./repos/bots.ts";
import { deleteUsersByIds } from "./repos/users.ts";
import { bots, users } from "./schema.ts";
import { SEED_BOT_NAME, seedBot, seedDevUser } from "./test-seed.ts";

const enabled = process.env.VERIFY_DATABASE === "1";
const runTag = `${process.pid}-${Date.now()}`;

describe.skipIf(!enabled)("bots repo", () => {
  let handle: DatabaseHandle;
  const userA = crypto.randomUUID();
  const userB = crypto.randomUUID();
  const seeded = crypto.randomUUID();

  beforeAll(async () => {
    handle = createDb();
    await handle.db.insert(users).values([
      { id: userA, email: `bots-a-${runTag}@example.com` },
      { id: userB, email: `bots-b-${runTag}@example.com` },
    ]);
  });

  afterAll(async () => {
    if (!handle) return;
    await deleteUsersByIds(handle.db, [userA, userB, seeded]);
    await handle.close();
  });

  async function botsOf(userId: string) {
    return handle.db.select().from(bots).where(eq(bots.userId, userId));
  }

  test("a new user has no bot until one is created (no default bot)", async () => {
    expect(await listBots(handle.db, { userId: userB })).toEqual([]);
    expect(await botsOf(userB)).toEqual([]);
  });

  test("seedBot creates the Assistant once and returns the same row afterwards", async () => {
    const first = await seedBot(handle.db, { userId: userA });
    const second = await seedBot(handle.db, { userId: userA });

    expect(first).toMatchObject({ name: SEED_BOT_NAME, userId: userA });
    expect(second.id).toBe(first.id);
    expect(await botsOf(userA)).toHaveLength(1);
  });

  test("seedDevUser gives the new user one bot and stays idempotent", async () => {
    const email = `bots-seeded-${runTag}@example.com`;
    await seedDevUser(handle.db, { id: seeded, email });
    await seedDevUser(handle.db, { id: seeded, email });

    expect(await botsOf(seeded)).toHaveLength(1);
  });

  test("every bot query is scoped to the owner", async () => {
    const bot = await createBot(handle.db, { userId: userA, name: "A's bot" });

    expect(await getBotForUser(handle.db, { botId: bot.id, userId: userB })).toBeUndefined();
    expect((await listBots(handle.db, { userId: userB })).map((row) => row.id)).not.toContain(
      bot.id,
    );
    expect(
      await updateBot(handle.db, { botId: bot.id, userId: userB, fields: { name: "stolen" } }),
    ).toBeUndefined();
    expect(await archiveBot(handle.db, { botId: bot.id, userId: userB })).toBeUndefined();

    const untouched = await getBotForUser(handle.db, { botId: bot.id, userId: userA });
    expect(untouched).toMatchObject({ name: "A's bot", archivedAt: null });
  });

  test("listBots puts pinned bots first, then by position, and leaves archived bots out", async () => {
    const assistant = await seedBot(handle.db, { userId: userA });
    const pinned = await createBot(handle.db, { userId: userA, name: "Pinned", pinned: true });
    const archived = await createBot(handle.db, { userId: userA, name: "Archived" });
    await archiveBot(handle.db, { botId: archived.id, userId: userA });

    const ids = (await listBots(handle.db, { userId: userA })).map((row) => row.id);
    expect(ids[0]).toBe(pinned.id);
    expect(ids[1]).toBe(assistant.id);
    expect(ids).not.toContain(archived.id);
  });

  test("archiveBot archives any bot of the user, the oldest one included", async () => {
    const assistant = await seedBot(handle.db, { userId: userA });
    expect(await archiveBot(handle.db, { botId: assistant.id, userId: userA })).toMatchObject({ id: assistant.id });

    const row = await getBotForUser(handle.db, { botId: assistant.id, userId: userA });
    expect(row?.archivedAt).toBeInstanceOf(Date);
  });
});

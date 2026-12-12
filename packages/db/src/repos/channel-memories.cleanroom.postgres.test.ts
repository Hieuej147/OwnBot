import { expect, onTestFinished, test } from "vitest";
import { createDb } from "../client.ts";
import { deleteUsersByIds } from "./users.ts";
import { createChannel } from "./channels.ts";
import { forgetChannelMemory, listChannelMemories, saveChannelMemory } from "./channel-memories.ts";
import { seedDevUser } from "../test-seed.ts";

test.skipIf(process.env.VERIFY_DATABASE !== "1")("channel memory deletion prefers an exact match and keeps other scopes intact", async () => {
  const { db, close } = createDb();
  const userId = crypto.randomUUID();
  const outsider = crypto.randomUUID();
  onTestFinished(async () => {
    try { await deleteUsersByIds(db, [userId, outsider]); }
    finally { await close(); }
  });
  await seedDevUser(db, { id: userId, email: `${userId}@example.test` });
  await seedDevUser(db, { id: outsider, email: `${outsider}@example.test` });
  const channel = await createChannel(db, { userId, name: "Inventory" });
  const other = await createChannel(db, { userId, name: "Dispatch" });
  const scope = { userId, channelId: channel.id };
  for (const text of ["Shelf A", "shelf a"]) {
    expect(await saveChannelMemory(db, { ...scope, text, botId: null })).toMatchObject({ status: "saved" });
  }
  await saveChannelMemory(db, { userId, channelId: other.id, text: "Shelf A", botId: null });
  expect(await forgetChannelMemory(db, { ...scope, userId: outsider, text: "Shelf A" })).toBe(false);
  expect(await forgetChannelMemory(db, { ...scope, text: " shelf a " })).toBe(true);
  expect((await listChannelMemories(db, scope)).map(({ text }) => text)).toEqual(["Shelf A"]);
  expect(await forgetChannelMemory(db, { ...scope, text: "SHELF A" })).toBe(true);
  expect(await forgetChannelMemory(db, { ...scope, text: "SHELF A" })).toBe(false);
  expect(await listChannelMemories(db, { userId, channelId: other.id })).toMatchObject([{ text: "Shelf A" }]);
});

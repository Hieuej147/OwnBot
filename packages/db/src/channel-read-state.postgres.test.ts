import { ChangeNotificationSchema } from "@ownbot/contracts";
import { sql } from "drizzle-orm";
import { expect, test } from "vitest";
import { CHANGE_CHANNEL, createDb } from "./client.ts";
import { createBot } from "./repos/bots.ts";
import { addChannelMember, appendChannelMessage, countUnreadChannels, createChannel, getChannelReadPosition, updateChannel,
  updateChannelReadState } from "./repos/channels.ts";
import { deleteUsersByIds } from "./repos/users.ts";
import { users } from "./schema.ts";

test.skipIf(process.env.VERIFY_DATABASE !== "1")("advances a group's read position without clearing newer replies and publishes to its owner", async () => {
  const handle = createDb();
  const { db } = handle;
  const userId = crypto.randomUUID();
  const other = crypto.randomUUID();
  try {
    await db.insert(users).values([userId, other].map((id) => ({ id, email: `${id}@example.test` })));
    const group = await createChannel(db, { userId, name: "Group read fixture" });
    const bot = await createBot(db, { userId, name: "Reader" });
    const channelId = group.id;
    await addChannelMember(db, { userId, channelId, botId: bot.id });
    const note = await appendChannelMessage(db, { channelId, actor: { kind: "person", userId }, text: "Question" });
    expect(await getChannelReadPosition(db, userId, channelId)).toEqual({ seq: note!.seq, readSeq: 0, unread: false });
    const actor = { kind: "bot", userId, botId: bot.id } as const;
    const first = (await appendChannelMessage(db, { channelId, actor, text: "First answer" }))!;
    const latest = (await appendChannelMessage(db, { channelId, actor, text: "New answer" }))!;
    expect(await countUnreadChannels(db, userId)).toBe(1);
    expect(await countUnreadChannels(db, other)).toBe(0);

    const recipients: unknown[] = [];
    const sentinel = crypto.randomUUID();
    let finish!: () => void;
    const flushed = new Promise<void>((resolve) => { finish = resolve; });
    const listener = await handle.listen(CHANGE_CHANNEL, (payload) => {
      if (payload === sentinel) { finish(); return; }
      const { change, userIds } = ChangeNotificationSchema.parse(JSON.parse(payload));
      if ((change.topic === "channel" || change.topic === "channel-read") && change.id === channelId) recipients.push({ userIds, change });
    });
    try {
      const partial = { seq: latest.seq, readSeq: first.seq, unread: true };
      expect(await getChannelReadPosition(db, other, channelId)).toBeUndefined();
      expect(await updateChannelReadState(db, other, channelId, latest.seq)).toBeUndefined();
      expect(await updateChannelReadState(db, userId, channelId, latest.seq + 1)).toBe("past_end");
      expect(await updateChannelReadState(db, userId, channelId, first.seq)).toEqual(partial);
      expect(await updateChannelReadState(db, userId, channelId, note!.seq)).toEqual(partial);
      expect(await countUnreadChannels(db, userId)).toBe(1);
      expect(await updateChannelReadState(db, userId, channelId, latest.seq)).toEqual({ seq: latest.seq, readSeq: latest.seq, unread: false });
      expect(await countUnreadChannels(db, userId)).toBe(0);
      await db.execute(sql`select pg_notify(${CHANGE_CHANNEL}, ${sentinel})`);
      await flushed;
      // A read change carries the new position, so clients update unread state without reloading the group.
      expect(recipients).toEqual([
        { userIds: [userId], change: { topic: "channel-read", id: channelId, position: partial } },
        { userIds: [userId], change: { topic: "channel-read", id: channelId, position: { seq: latest.seq, readSeq: latest.seq, unread: false } } },
      ]);
    } finally {
      await listener.unlisten();
    }
    await appendChannelMessage(db, { channelId, actor, text: "One more answer" });
    await updateChannel(db, { userId, channelId, archived: true });
    expect(await countUnreadChannels(db, userId)).toBe(0);
  } finally {
    await deleteUsersByIds(db, [userId, other]);
    await handle.close();
  }
});

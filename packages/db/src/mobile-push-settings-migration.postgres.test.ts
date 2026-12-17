import { migrate } from "drizzle-orm/postgres-js/migrator";
import { sql } from "drizzle-orm";
import { expect, test } from "vitest";
import { applyMigrationsBefore, createScratchDatabase, migrationsFolder } from "./migration-test-db.ts";
import { mobilePushSettings, registerMobilePush, updateMobilePushSettings } from "./repos/mobile-push.ts";
import { getChannelReadPosition } from "./repos/channels.ts";
import { mobilePushTokens } from "./schema.ts";

test.skipIf(process.env.VERIFY_DATABASE !== "1")("existing phone registrations gain default notification settings and keep edits on token rotation", async () => {
  const scratch = await createScratchDatabase();
  try {
    const { db } = scratch.handle;
    await applyMigrationsBefore(scratch.handle, 183);
    const userId = crypto.randomUUID();
    const otherUserId = crypto.randomUUID();
    const deviceId = crypto.randomUUID();
    const otherDeviceId = crypto.randomUUID();
    const registrationId = crypto.randomUUID();
    const channelId = crypto.randomUUID();
    await db.execute(sql`insert into users (id, email) values (${userId}, 'push-upgrade@example.test'), (${otherUserId}, 'push-other@example.test')`);
    await db.execute(sql`insert into host_device_keys (id, user_id, name, key_hash, expires_at) values
      (${deviceId}, ${userId}, 'Phone', 'push-upgrade-key-fixture', now() + interval '1 day'),
      (${otherDeviceId}, ${userId}, 'Another phone', 'push-other-key-fixture', now() + interval '1 day')`);
    await db.execute(sql`insert into mobile_push_tokens (id, device_id, token) values (${registrationId}, ${deviceId}, 'ExpoPushToken[old-fixture]')`);
    await db.execute(sql`insert into channels (id, user_id, name) values (${channelId}, ${userId}, 'Existing group')`);
    await migrate(db, { migrationsFolder });

    expect(await db.select({ androidHeadless: mobilePushTokens.androidHeadless }).from(mobilePushTokens)).toEqual([{ androidHeadless: false }]);
    expect(await getChannelReadPosition(db, userId, channelId)).toEqual({ seq: 0, readSeq: 0, unread: false });
    const defaults = { messages: true, attention: true, routines: true };
    expect(await mobilePushSettings(db, userId, deviceId, registrationId)).toEqual(defaults);
    expect(await mobilePushSettings(db, userId, otherDeviceId, registrationId)).toBeUndefined();
    expect(await updateMobilePushSettings(db, otherUserId, deviceId, registrationId, { messages: false })).toBeUndefined();
    const updated = { ...defaults, routines: false };
    expect(await updateMobilePushSettings(db, userId, deviceId, registrationId, { routines: false })).toEqual(updated);

    const rotated = await registerMobilePush(db, userId, deviceId, "ExpoPushToken[new-fixture]");
    expect(rotated).not.toBe(registrationId);
    expect(await mobilePushSettings(db, userId, deviceId, registrationId)).toBeUndefined();
    expect(await mobilePushSettings(db, userId, deviceId, rotated!)).toEqual(updated);
  } finally {
    await scratch.drop();
  }
});

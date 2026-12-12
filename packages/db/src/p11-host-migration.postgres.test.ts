import { expect, test } from "vitest";
import { sql } from "drizzle-orm";
import { migrate } from "drizzle-orm/postgres-js/migrator";
import { applyMigrationsBefore, createScratchDatabase, migrationsFolder } from "./migration-test-db.ts";
import { getUserRole } from "./repos/auth.ts";
import { listHostAccess } from "./repos/host-membership.ts";
import { createSchedule } from "./repos/schedules.ts";
import { getThreadForUser } from "./repos/threads.ts";
import { DEV_USER_ID, ensureSingleUser } from "./seed.ts";

test.skipIf(process.env.VERIFY_DATABASE !== "1")("host migration retains legacy single-user resources, identity, and chat history", async () => {
  const scratch = await createScratchDatabase();
  try {
    const { db } = scratch.handle;
    await applyMigrationsBefore(scratch.handle, 148);
    const botId = crypto.randomUUID();
    const threadId = crypto.randomUUID();
    const serverId = crypto.randomUUID();
    await db.execute(sql`insert into users (id, email) values (${DEV_USER_ID}, 'legacy@example.test')`);
    await db.execute(sql`insert into user_roles (user_id, role) values (${DEV_USER_ID}, 'user')`);
    await db.execute(sql`insert into bots (id, user_id, name) values (${botId}, ${DEV_USER_ID}, 'Legacy bot')`);
    await db.execute(sql`insert into threads (id, user_id, bot_id) values (${threadId}, ${DEV_USER_ID}, ${botId})`);
    await db.execute(sql`insert into messages (id, thread_id, role, content) values ('m1', ${threadId}, 'user', '{"text":"legacy"}')`);
    await db.execute(sql`insert into mcp_servers (id, user_id, slug, name, transport, endpoint)
      values (${serverId}, ${DEV_USER_ID}, 'legacy', 'Legacy MCP', 'streamable_http', 'https://mcp.example.test/')`);

    await migrate(db, { migrationsFolder });
    expect(await getUserRole(db, DEV_USER_ID)).toBe("member");
    expect(await listHostAccess(db, DEV_USER_ID)).toEqual({ bots: [botId], botLevels: [{ botId, level: "chat" }], mcpServers: [serverId] });
    await ensureSingleUser(db);
    expect(await getUserRole(db, DEV_USER_ID)).toBe("owner");
    expect(await getThreadForUser(db, { userId: DEV_USER_ID, threadId })).toMatchObject({ id: threadId, userId: DEV_USER_ID, botId });
    expect(await db.execute(sql`select content->>'text' as text from messages where thread_id = ${threadId}`)).toEqual([{ text: "legacy" }]);
  } finally {
    await scratch.drop();
  }
});

test.skipIf(process.env.VERIFY_DATABASE !== "1")("routine migration preserves existing schedules and scopes names and threads to creators", async () => {
  const scratch = await createScratchDatabase();
  try {
    const { db } = scratch.handle;
    await applyMigrationsBefore(scratch.handle, 158);
    const owner = crypto.randomUUID();
    const member = crypto.randomUUID();
    const botId = crypto.randomUUID();
    const threadId = crypto.randomUUID();
    const oldRoutine = crypto.randomUUID();
    await db.execute(sql`insert into users (id, email) values (${owner}, 'owner@example.test'), (${member}, 'member@example.test')`);
    await db.execute(sql`insert into user_roles (user_id, role) values (${owner}, 'owner'), (${member}, 'member')`);
    await db.execute(sql`insert into bots (id, user_id, name) values (${botId}, ${owner}, 'Shared')`);
    await db.execute(sql`insert into threads (id, user_id, bot_id) values (${threadId}, ${owner}, ${botId})`);
    await db.execute(sql`insert into schedules (id, user_id, bot_id, thread_id, name, cron, timezone, prompt)
      values (${oldRoutine}, ${owner}, ${botId}, ${threadId}, 'Report', '0 9 * * *', 'UTC', 'Old prompt')`);
    await db.execute(sql`insert into host_bot_grants (user_id, bot_id, level) values (${member}, ${botId}, 'chat')`);

    await migrate(db, { migrationsFolder });
    expect(await db.execute(sql`select user_id, enabled, pause_reason from schedules where id = ${oldRoutine}`))
      .toEqual([{ user_id: owner, enabled: true, pause_reason: null }]);
    const draft = { userId: member, botId, name: "Report", cron: "0 9 * * *", timezone: "UTC", prompt: "Member prompt", nextRunAt: null };
    expect(await createSchedule(db, { ...draft, threadId })).toBe("not_found");
    expect(await createSchedule(db, draft)).toMatchObject({ userId: member, botId });
    expect(await createSchedule(db, draft)).toBe("duplicate_name");
    await expect(db.execute(sql`update schedules set pause_reason = 'access_revoked' where id = ${oldRoutine}`)).rejects.toMatchObject({ cause: { code: "23514" } });
  } finally {
    await scratch.drop();
  }
});

test.skipIf(process.env.VERIFY_DATABASE !== "1")("provider grants migration keeps existing boolean grants at chat and starts with no member providers enabled", async () => {
  const scratch = await createScratchDatabase();
  try {
    const { db } = scratch.handle;
    await applyMigrationsBefore(scratch.handle, 157);
    const ownerId = crypto.randomUUID();
    const memberId = crypto.randomUUID();
    const botId = crypto.randomUUID();
    await db.execute(sql`insert into users (id, email) values (${ownerId}, 'owner@example.test'), (${memberId}, 'member@example.test')`);
    await db.execute(sql`insert into user_roles (user_id, role) values (${ownerId}, 'owner'), (${memberId}, 'member')`);
    await db.execute(sql`insert into bots (id, user_id, name) values (${botId}, ${ownerId}, 'Previously shared')`);
    await db.execute(sql`insert into host_bot_grants (user_id, bot_id) values (${memberId}, ${botId})`);

    await migrate(db, { migrationsFolder });
    expect((await listHostAccess(db, memberId)).botLevels).toEqual([{ botId, level: "chat" }]);
    expect(await db.execute(sql`select member_private, member_edited from bots where id = ${botId}`))
      .toEqual([{ member_private: false, member_edited: false }]);
    expect(await db.execute(sql`select provider from host_member_providers`)).toEqual([]);
    await expect(db.execute(sql`update host_bot_grants set level = 'none' where bot_id = ${botId}`)).rejects.toMatchObject({ cause: { code: "23514" } });
  } finally {
    await scratch.drop();
  }
});

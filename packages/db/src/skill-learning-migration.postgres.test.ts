import { sql } from "drizzle-orm";
import { migrate } from "drizzle-orm/postgres-js/migrator";
import { describe, expect, onTestFinished, test } from "vitest";
import { applyMigrationsBefore, createScratchDatabase, migrationsFolder } from "./migration-test-db.ts";
import { canManageLearnedSkill, getSkillLearningMode, getSkillQuestion, installSkillQuestion, listSkillQuestions, setSkillLearningMode, stageSkillQuestion } from "./repos/skill-learning.ts";
import { createThread, getThreadForUser } from "./repos/threads.ts";
import { setUserRole } from "./repos/auth.ts";
import { hostBotGrants } from "./schema.ts";

describe.skipIf(process.env.VERIFY_DATABASE !== "1")("skill learning migration 0159", () => {
  test("preserves existing chats, defaults to automatic, and fences stored drafts by owner", async () => {
    const scratch = await createScratchDatabase();
    onTestFinished(() => scratch.drop());
    await applyMigrationsBefore(scratch.handle, 159);
    const { db } = scratch.handle;
    const [userId, otherId, botId, threadId] = Array.from({ length: 4 }, () => crypto.randomUUID()) as [string, string, string, string];
    await db.execute(sql`insert into users (id, email) values (${userId}, 'owner@example.test'), (${otherId}, 'other@example.test')`);
    await db.execute(sql`insert into bots (id, user_id, name) values (${botId}, ${userId}, 'Bot')`);
    await db.execute(sql`insert into threads (id, user_id, bot_id) values (${threadId}, ${userId}, ${botId})`);
    await migrate(db, { migrationsFolder });

    expect(await getThreadForUser(db, { userId, threadId })).toMatchObject({ botId });
    expect(await getSkillLearningMode(db)).toBe("automatic");
    await setSkillLearningMode(db, "off");
    await setSkillLearningMode(db, "ask");
    expect(await getSkillLearningMode(db)).toBe("ask");
    await expect(db.execute(sql`insert into skill_learning_settings (singleton, mode) values (false, 'ask')`)).rejects.toThrow();
    await expect(db.execute(sql`insert into skill_questions (user_id, thread_id, bot_id, dedupe_key, kind, draft)
      values (${otherId}, ${threadId}, ${botId}, 'create:report', 'create', '{}'::jsonb)`)).rejects.toThrow();

    await setUserRole(db, userId, "owner");
    await setUserRole(db, otherId, "member");
    await db.insert(hostBotGrants).values({ userId: otherId, botId });
    const privateThread = await createThread(db, { userId: otherId, botId });
    const memberScope = { userId: otherId, botId, threadId: privateThread.id };
    const draft = { name: "monthly-digest", description: "Prepare the recurring report", whenToUse: "On reporting day",
      steps: ["Verify dates"], checks: [], askFirst: [], source: { threadId: privateThread.id, turnIds: [crypto.randomUUID()] } };
    const proposal = await db.transaction((tx) => stageSkillQuestion(tx, memberScope, draft));
    expect(proposal).toBeDefined();
    expect(await listSkillQuestions(db, memberScope)).toMatchObject([{ id: proposal!.id, createdAt: proposal!.createdAt.toISOString() }]);
    expect(await getSkillQuestion(db, { ...memberScope, id: proposal!.id, userId })).toBeUndefined();
    expect(await canManageLearnedSkill(db, otherId, userId)).toBe(false);
    expect(await installSkillQuestion(db, proposal!, { description: "Report", content: "Report" }, false)).toBe("not_found");
  });
});

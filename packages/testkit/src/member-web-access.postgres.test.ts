import { and, eq } from "drizzle-orm";
import { expect, test } from "vitest";
import {
  auditEvents, bots, changeMemberWebAccess, createBot, getMemberWebAccess, putBotWebAccess,
} from "@ownbot/db";
import { createScratchDatabase, migrateScratchDatabase } from "@ownbot/db/migration-test-db";
import { asUser, createAgentHarness, seedActor, signInAs } from "./harness.ts";

test.skipIf(process.env.VERIFY_DATABASE !== "1")("owner grants and revokes member Web access and audits both scopes", { timeout: 60_000 }, async () => {
  const scratch = await createScratchDatabase();
  const harness = createAgentHarness({ database: scratch.handle });
  const { db } = harness;
  try {
    await migrateScratchDatabase(scratch);
    const owner = await seedActor(db);
    await signInAs(db, owner, "owner");
    const member = await seedActor(db);
    const admin = await seedActor(db);
    await signInAs(db, admin, "admin");
    const bot = await createBot(db, { userId: member, name: "Private Web access fixture" });
    const setBot = (webAccess: boolean) => putBotWebAccess(db, { botId: bot.id, userId: member, webAccess });
    const grant = (allowed: boolean, actor = owner) => harness.app.request("/api/admin/people/" + member + "/web-access", {
      method: "PUT",
      headers: { ...asUser(actor), "content-type": "application/json" },
      body: JSON.stringify({ allowed }),
    });

    expect(bot).toMatchObject({ memberPrivate: true, webAccess: false });
    expect(await getMemberWebAccess(db, member)).toBe(false);
    expect(await setBot(true)).toMatchObject({ status: "forbidden" });
    expect((await grant(true, admin)).status).toBe(403);
    expect((await grant(true, member)).status).toBe(404);
    expect((await grant(true)).status).toBe(204);
    expect(await setBot(true)).toMatchObject({ status: "saved" });
    const [open] = await db.select().from(bots).where(and(eq(bots.userId, member), eq(bots.id, bot.id)));
    expect(open).toMatchObject({ memberPrivate: true, webAccess: true });
    expect((await grant(false)).status).toBe(204);
    expect(await setBot(true)).toMatchObject({ status: "forbidden" });

    await changeMemberWebAccess(db, owner, true);
    expect(await getMemberWebAccess(db, member)).toBe(true);
    expect(await setBot(true)).toMatchObject({ status: "saved" });
    expect((await grant(false)).status).toBe(204);
    expect(await getMemberWebAccess(db, member)).toBe(false);
    await changeMemberWebAccess(db, owner, true);
    expect(await getMemberWebAccess(db, member)).toBe(true);
    expect(await setBot(true)).toMatchObject({ status: "saved" });
    await changeMemberWebAccess(db, owner, false);
    const [closed] = await db.select().from(bots).where(and(eq(bots.userId, member), eq(bots.id, bot.id)));
    expect(closed?.webAccess).toBe(false);
    const events = await db.select({ event: auditEvents.eventType, target: auditEvents.target })
      .from(auditEvents).where(eq(auditEvents.userId, owner));
    expect(events).toEqual(expect.arrayContaining([
      { event: "person.web_access_granted", target: { personId: member } },
      { event: "person.web_access_revoked", target: { personId: member } },
      { event: "person.web_access_granted", target: { reason: "all_members" } },
      { event: "person.web_access_revoked", target: { reason: "all_members" } },
    ]));
  } finally {
    await harness.close();
    await scratch.drop();
  }
});

import { eq } from "drizzle-orm";
import { afterAll, describe, expect, test } from "vitest";
import { bots, deleteUsersByIds } from "@ownbot/db";
import { sandboxScreenForDb } from "../../../apps/server/src/services/sandbox-screen.ts";
import { createAgentHarness, seededBotId, seedActor } from "./harness.ts";

describe.skipIf(process.env.VERIFY_DATABASE !== "1")("computer prewarm on Postgres", () => {
  let harness: ReturnType<typeof createAgentHarness> | undefined;
  const users: string[] = [];

  afterAll(async () => {
    if (!harness) return;
    try {
      await deleteUsersByIds(harness.db, users);
    } finally {
      await harness.close();
    }
  });

  test("only an active CLI bot with a provider needs a warm computer, and only for someone who may use it", async () => {
    harness = createAgentHarness();
    const { app, db } = harness;
    const userId = await seedActor(db);
    const stranger = await seedActor(db);
    users.push(userId, stranger);
    const botId = await seededBotId(app, userId);
    const ports = sandboxScreenForDb(db);
    const needs = (actor: string) => ports.repliesNeedComputer({ userId: actor, botId });
    const update = (patch: Partial<typeof bots.$inferInsert>) => db.update(bots).set(patch).where(eq(bots.id, botId));

    await update({ runtimeKind: "cli", provider: null });
    expect(await needs(userId)).toBe(false);

    await update({ provider: "codex" });
    expect(await needs(userId)).toBe(true);
    expect(await needs(stranger)).toBe(false);
    expect(await ports.repliesNeedComputer({ userId, botId: crypto.randomUUID() })).toBe(false);

    await update({ archivedAt: new Date() });
    expect(await needs(userId)).toBe(false);

    await update({ archivedAt: null, runtimeKind: "agui_remote", provider: null, runtimeEndpointUrl: "https://agent.example.test/agui" });
    expect(await needs(userId)).toBe(false);
  });
});

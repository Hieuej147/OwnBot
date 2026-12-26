import { eq, sql } from "drizzle-orm";
import { migrate } from "drizzle-orm/postgres-js/migrator";
import { afterAll, beforeAll, expect, test } from "vitest";
import { createScratchDatabase, migrationsFolder, type ScratchDatabase } from "./migration-test-db.ts";
import { serviceInstances } from "./schema.ts";
import { registerServiceInstance, heartbeatServiceInstance, unregisterServiceInstance } from "./repos/service-instances.ts";

let scratch: ScratchDatabase;
beforeAll(async () => {
  if (process.env.VERIFY_DATABASE !== "1") return;
  scratch = await createScratchDatabase();
  await migrate(scratch.handle.db, { migrationsFolder });
});
afterAll(async () => { await scratch?.drop(); });

test.skipIf(process.env.VERIFY_DATABASE !== "1")("only one simultaneous API registration succeeds; workers can coexist", async () => {
  const { db } = scratch.handle;
  const api = () => ({ id: crypto.randomUUID(), role: "api" as const, version: "test" });
  const worker = { id: crypto.randomUUID(), role: "worker" as const, version: "test" };
  const [first, second] = [api(), api()];
  let release!: () => void;
  const barrier = new Promise<void>((resolve) => { release = resolve; });
  const attempts = [first, second].map(async (instance) => {
    await barrier;
    return registerServiceInstance(db, instance);
  });
  release();
  const results = await Promise.allSettled(attempts);
  expect(results.filter(({ status }) => status === "fulfilled")).toHaveLength(1);
  expect(results.find(({ status }) => status === "rejected")).toMatchObject({
    reason: { message: expect.stringMatching(/ARTIFACT_STORE=local/) },
  });
  await registerServiceInstance(db, worker);
  await registerServiceInstance(db, { ...worker, id: crypto.randomUUID() });
  expect(await db.select().from(serviceInstances)).toHaveLength(3);
  const [active, rejected] = results[0]?.status === "fulfilled" ? [first, second] : [second, first];
  await unregisterServiceInstance(db, active.id);
  await registerServiceInstance(db, rejected);

  await db.update(serviceInstances).set({ lastSeen: sql`clock_timestamp() - interval '1 day'` })
    .where(eq(serviceInstances.id, rejected.id));
  expect(await heartbeatServiceInstance(db, rejected)).toBe(false);
  const next = api();
  await registerServiceInstance(db, next);
  expect(await heartbeatServiceInstance(db, next)).toBe(true);
  expect(await db.select().from(serviceInstances).where(eq(serviceInstances.role, "api")))
    .toEqual([expect.objectContaining({ id: next.id, version: "test", startedAt: expect.any(Date), lastSeen: expect.any(Date) })]);
  await unregisterServiceInstance(db, next.id);
});

test.skipIf(process.env.VERIFY_DATABASE !== "1")("S3 APIs can start together and cannot mix with a live local API", async () => {
  const { db } = scratch.handle;
  const api = () => ({ id: crypto.randomUUID(), role: "api" as const, version: "test" });
  const local = api();
  const s3 = { ...api(), artifactStore: "s3" as const };
  const secondS3 = { ...s3, id: crypto.randomUUID() };

  await registerServiceInstance(db, local);
  await expect(registerServiceInstance(db, s3)).rejects.toThrow("ARTIFACT_STORE=local");
  await db.update(serviceInstances).set({ lastSeen: sql`clock_timestamp() - interval '1 day'` })
    .where(eq(serviceInstances.id, local.id));

  await Promise.all([registerServiceInstance(db, s3), registerServiceInstance(db, secondS3)]);
  await expect(registerServiceInstance(db, api())).rejects.toThrow("ARTIFACT_STORE=local");
  expect(await heartbeatServiceInstance(db, s3)).toBe(true);
  expect(await heartbeatServiceInstance(db, secondS3)).toBe(true);
  expect(await heartbeatServiceInstance(db, local)).toBe(false);
  expect(await db.select().from(serviceInstances).where(eq(serviceInstances.role, "api"))).toHaveLength(2);
});

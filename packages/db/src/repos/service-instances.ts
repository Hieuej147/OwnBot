import { and, eq, sql } from "drizzle-orm";
import type { Db } from "../client.ts";
import { serviceInstances, type ServiceArtifactStore, type ServiceRole } from "../schema.ts";

export const SERVICE_INSTANCE_TTL_MS = 30_000;
export interface ServiceInstance {
  id: string;
  role: ServiceRole;
  version: string;
  artifactStore?: ServiceArtifactStore;
}

const live = sql`${serviceInstances.lastSeen} > clock_timestamp() - ${SERVICE_INSTANCE_TTL_MS} * interval '1 millisecond'`;

export class LocalArtifactReplicaError extends Error {
  constructor() { super("ARTIFACT_STORE=local permits only one live API instance"); }
}

export async function registerServiceInstance(db: Db, instance: ServiceInstance): Promise<void> {
  await db.transaction(async (tx) => {
    if (instance.role === "api") {
      // Serialize API starts on this database, also when DML uses transaction pooling.
      await tx.execute(sql`select pg_advisory_xact_lock(1869506402, 13)`);
      const [active] = await tx.select({ id: serviceInstances.id }).from(serviceInstances)
        .where(and(eq(serviceInstances.role, "api"), live,
          instance.artifactStore === "s3" ? eq(serviceInstances.artifactStore, "local") : undefined)).limit(1);
      if (active) throw new LocalArtifactReplicaError();
    }
    await tx.delete(serviceInstances).where(and(eq(serviceInstances.role, instance.role), sql`not (${live})`));
    await tx.insert(serviceInstances).values(instance);
  }, { isolationLevel: "read committed" });
}

export async function heartbeatServiceInstance(db: Db, instance: ServiceInstance): Promise<boolean> {
  if (instance.role !== "api") {
    await db.insert(serviceInstances).values(instance).onConflictDoUpdate({
      target: serviceInstances.id, set: { lastSeen: sql`clock_timestamp()` },
    });
    return true;
  }
  const [renewed] = await db.update(serviceInstances).set({ lastSeen: sql`clock_timestamp()` })
    .where(and(eq(serviceInstances.id, instance.id), live)).returning({ id: serviceInstances.id });
  return renewed !== undefined;
}

export async function unregisterServiceInstance(db: Db, id: string): Promise<void> {
  await db.delete(serviceInstances).where(eq(serviceInstances.id, id));
}

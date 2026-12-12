import { asc, eq, sql } from "drizzle-orm";
import { BOUNDARY_RULES_MAX, type BoundaryRule } from "@ownbot/contracts";
import type { Db, DbTransaction } from "../client.ts";
import { type PolicyBoundaryRow, policyBoundaries } from "../schema.ts";

/** Every Boundaries rule of the deployment, oldest first. */
export async function listBoundaryRules(db: Db | DbTransaction): Promise<PolicyBoundaryRow[]> {
  return db.select().from(policyBoundaries).orderBy(asc(policyBoundaries.createdAt), asc(policyBoundaries.id));
}

/** The rules as the policy evaluates them. */
export async function loadBoundaryRules(db: Db | DbTransaction): Promise<BoundaryRule[]> {
  return db.select({ id: policyBoundaries.id, label: policyBoundaries.label, expression: policyBoundaries.expression }).from(policyBoundaries);
}

export type InsertBoundaryResult = { status: "created"; rule: PolicyBoundaryRow } | { status: "limit" };

/**
 * Stores a rule whose expression the caller already checked. At most BOUNDARY_RULES_MAX rules: the
 * count and the insert share a transaction-level advisory lock, so two administrators adding at once
 * cannot pass the limit together.
 */
export async function insertBoundaryRule(db: Db, input: { label: string; expression: string; createdBy: string }): Promise<InsertBoundaryResult> {
  return db.transaction(async (tx) => {
    await tx.execute(sql`select pg_advisory_xact_lock(hashtext('ownbot:policy_boundaries'))`);
    const [{ count }] = await tx.select({ count: sql<number>`count(*)::int` }).from(policyBoundaries) as [{ count: number }];
    if (count >= BOUNDARY_RULES_MAX) return { status: "limit" } as const;
    const [rule] = await tx.insert(policyBoundaries).values(input).returning();
    return { status: "created", rule: rule! } as const;
  });
}

/** Removes one rule; false when there is none with that id. */
export async function deleteBoundaryRule(db: Db, id: string): Promise<boolean> {
  const deleted = await db.delete(policyBoundaries).where(eq(policyBoundaries.id, id)).returning({ id: policyBoundaries.id });
  return deleted.length > 0;
}

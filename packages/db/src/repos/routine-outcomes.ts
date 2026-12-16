import { and, eq, isNotNull, isNull, or } from "drizzle-orm";
import { RoutineOutcomeSchema, type RoutineOutcome, type RunLease, type RunScope } from "@ownbot/contracts";
import type { Db, DbTransaction } from "../client.ts";
import { runs } from "../schema.ts";
import { lockActorAccess } from "./actor-access.ts";
import { ownedRun } from "./run-fence.ts";
import { withRunLease } from "./run-leases.ts";
import { lockThreadForWrite } from "./threads.ts";

export async function recordRoutineOutcome(db: Db, scope: RunScope, input: RoutineOutcome, lease?: RunLease): Promise<boolean> {
  const outcome = RoutineOutcomeSchema.parse(input);
  const save = async (tx: DbTransaction) => {
    const [row] = await tx.update(runs).set({ routineOutcome: outcome }).where(and(ownedRun(scope),
      eq(runs.status, "running"), isNull(runs.stopRequestedAt),
      or(eq(runs.initiator, "routine"), isNotNull(runs.taskId)),
      lease ? eq(runs.leaseOwner, lease.owner) : isNull(runs.leaseOwner))).returning({ id: runs.id });
    return Boolean(row);
  };
  if (lease) return withRunLease(db, lease, scope, save);
  return db.transaction(async (tx) => {
    await lockThreadForWrite(tx, scope);
    if (!await lockActorAccess(tx, scope.userId)) return false;
    return save(tx);
  });
}

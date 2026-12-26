import { RunScopeSchema } from "@ownbot/contracts";
import { claimRunLease, createDb } from "@ownbot/db";

const scope = RunScopeSchema.parse(JSON.parse(process.argv[2]!));
const { db } = createDb();
const lease = await claimRunLease(db, { ...scope, owner: crypto.randomUUID(), durationMs: 30_000, maxInteractive: 64 });
// Hold at the claim boundary until the parent kills the process.
process.on("disconnect", () => process.exit());
process.send!(lease ?? null);

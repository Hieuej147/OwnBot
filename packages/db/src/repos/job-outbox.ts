import { and, asc, eq, getTableColumns, gt, lte, ne, notInArray, or, sql } from "drizzle-orm";
import { BackgroundJobSchema, JobReceiptSchema, backgroundJobKey, type BackgroundJob, type JobReceipt } from "@ownbot/contracts";
import type { Db, DbTransaction } from "../client.ts";
import { jobOutbox } from "../schema.ts";

export interface OutboxPublication {
  job: BackgroundJob;
  receipt: JobReceipt;
  operation: "enqueue" | "cancel";
  availableAt: Date;
  maxAttempts: number;
  repair: boolean;
}
/** Keep PostgreSQL microseconds; converting this to Date can repeat the cursor row forever. */
export interface OutboxCursor { at: string; id: string }

/** Use the caller's business transaction so a committed intent cannot lose its job. */
export async function stageBackgroundJob(db: Db | DbTransaction, input: { job: BackgroundJob; availableAt: Date; maxAttempts?: number }): Promise<JobReceipt> {
  const job = BackgroundJobSchema.parse(input.job);
  const key = backgroundJobKey(job);
  if (!Number.isFinite(input.availableAt.getTime())) throw new Error("Invalid job availability");
  const maxAttempts = input.maxAttempts ?? 10;
  if (!Number.isInteger(maxAttempts) || maxAttempts < 1 || maxAttempts > 25) throw new Error("Invalid job attempt limit");
  const [row] = await db.insert(jobOutbox).values({ userId: job.payload.userId, key, operation: "enqueue", job, availableAt: input.availableAt, maxAttempts })
    .onConflictDoUpdate({ target: [jobOutbox.userId, jobOutbox.key], set: { operation: "enqueue", job, availableAt: input.availableAt, maxAttempts, revision: sql`${jobOutbox.revision} + 1`, updatedAt: sql`clock_timestamp()` } }).returning();
  return { userId: row!.userId, key: row!.key, revision: row!.revision };
}

export async function cancelBackgroundJob(db: Db | DbTransaction, input: BackgroundJob): Promise<JobReceipt | undefined> {
  const job = BackgroundJobSchema.parse(input);
  const key = backgroundJobKey(job);
  const [row] = await db.update(jobOutbox).set({ operation: "cancel", revision: sql`${jobOutbox.revision} + 1`, updatedAt: sql`clock_timestamp()` })
    .where(and(eq(jobOutbox.userId, job.payload.userId), eq(jobOutbox.key, key), ne(jobOutbox.operation, "cancel"))).returning();
  if (row) return { userId: row.userId, key: row.key, revision: row.revision };
  const [existing] = await db.select().from(jobOutbox).where(and(eq(jobOutbox.userId, job.payload.userId), eq(jobOutbox.key, key)));
  return existing ? { userId: existing.userId, key: existing.key, revision: existing.revision } : undefined;
}

/** Leave run settlement and already-claimed sends to finish or recover under their fences. */
export async function cancelActorAutomationJobs(tx: DbTransaction, userId: string): Promise<void> {
  await tx.update(jobOutbox).set({ operation: "cancel", revision: sql`${jobOutbox.revision} + 1`, updatedAt: sql`clock_timestamp()` })
    .where(and(eq(jobOutbox.userId, userId), eq(jobOutbox.operation, "enqueue"),
      notInArray(sql`${jobOutbox.job}->>'name'`, ["run.continue", "messaging.deliver"])));
}

/** A stale/replaced/cancelled queue payload is never authority to execute a business action. */
export async function isCurrentBackgroundJob(db: Db | DbTransaction, input: JobReceipt): Promise<boolean> {
  const receipt = JobReceiptSchema.parse(input);
  const [row] = await db.select({ id: jobOutbox.id }).from(jobOutbox).where(and(eq(jobOutbox.userId, receipt.userId), eq(jobOutbox.key, receipt.key), eq(jobOutbox.revision, receipt.revision), eq(jobOutbox.operation, "enqueue")));
  return !!row;
}

/**
 * isCurrentBackgroundJob inside a transaction that will retire the job: the row stays locked, so
 * a duplicate delivery of the same receipt waits and then finds it retired instead of racing it.
 */
export async function lockCurrentBackgroundJob(tx: DbTransaction, input: JobReceipt): Promise<boolean> {
  const receipt = JobReceiptSchema.parse(input);
  const [row] = await tx.select({ id: jobOutbox.id }).from(jobOutbox).where(and(eq(jobOutbox.userId, receipt.userId), eq(jobOutbox.key, receipt.key), eq(jobOutbox.revision, receipt.revision), eq(jobOutbox.operation, "enqueue"))).for("update");
  return !!row;
}

/** A delayed worker can retire only the receipt revision it was given. */
export async function retireBackgroundJob(db: Db | DbTransaction, input: JobReceipt): Promise<boolean> {
  const receipt = JobReceiptSchema.parse(input);
  const rows = await db.update(jobOutbox).set({ operation: "cancel", revision: sql`${jobOutbox.revision} + 1`, updatedAt: sql`clock_timestamp()` })
    .where(and(eq(jobOutbox.userId, receipt.userId), eq(jobOutbox.key, receipt.key), eq(jobOutbox.revision, receipt.revision), eq(jobOutbox.operation, "enqueue"))).returning({ id: jobOutbox.id });
  return rows.length === 1;
}

/** Waiting for a thread or capacity is not a failed execution attempt. */
export async function deferBackgroundJob(db: Db | DbTransaction, input: JobReceipt, availableAt?: Date): Promise<void> {
  const receipt = JobReceiptSchema.parse(input);
  await db.update(jobOutbox).set({ availableAt: availableAt ?? sql`clock_timestamp() + interval '1 second'`, revision: sql`${jobOutbox.revision} + 1`, updatedAt: sql`clock_timestamp()` })
    .where(and(eq(jobOutbox.userId, receipt.userId), eq(jobOutbox.key, receipt.key), eq(jobOutbox.revision, receipt.revision), eq(jobOutbox.operation, "enqueue")));
}

function publicationQuery(tx: DbTransaction) {
  return async (strings: TemplateStringsArray, ...parameters: unknown[]): Promise<readonly Record<string, unknown>[]> =>
    await tx.execute(sql(strings, ...parameters));
}

/**
 * Publish under row locks, including the acknowledgement. The callback can share the transaction
 * for its queue write. The worker must still validate its receipt and claim the business lease.
 * Published desired jobs inside the lookahead are re-offered: lost queue rows are repaired too.
 */
export async function publishJobOutboxBatch(db: Db, input: {
  publish(publication: OutboxPublication, query: ReturnType<typeof publicationQuery>): Promise<void>;
  cursor?: OutboxCursor | null;
  batchSize?: number;
  pendingOnly?: boolean;
}): Promise<{ count: number; cursor: OutboxCursor | null }> {
  const batchSize = input.batchSize ?? 100;
  if (!Number.isInteger(batchSize) || batchSize < 1 || batchSize > 100) throw new Error("Invalid outbox batch size");
  return db.transaction(async (tx) => {
    const query = publicationQuery(tx);
    const pending = sql`${jobOutbox.publishedRevision} is distinct from ${jobOutbox.revision}`;
    const rows = await tx.select({ ...getTableColumns(jobOutbox), cursorAt: sql<string>`${jobOutbox.createdAt}::text` }).from(jobOutbox).where(and(
      input.pendingOnly ? pending : or(pending, and(eq(jobOutbox.operation, "enqueue"), lte(jobOutbox.availableAt, sql`clock_timestamp() + interval '60 seconds'`))),
      input.cursor ? or(gt(jobOutbox.createdAt, sql`${input.cursor.at}::timestamptz`), and(eq(jobOutbox.createdAt, sql`${input.cursor.at}::timestamptz`), gt(jobOutbox.id, input.cursor.id))) : undefined,
    )).orderBy(asc(jobOutbox.createdAt), asc(jobOutbox.id)).limit(batchSize).for("update", { skipLocked: true });
    for (const row of rows) {
      const job = BackgroundJobSchema.parse(row.job);
      // Accept cancellation records for legacy keys that omit the thread ID.
      if ((row.operation === "enqueue" && backgroundJobKey(job) !== row.key) || job.payload.userId !== row.userId || !row.key.startsWith(`${row.userId}:`)) throw new Error("Invalid stored job scope");
      const repair = row.publishedRevision === row.revision;
      await input.publish({ job, receipt: { userId: row.userId, key: row.key, revision: row.revision }, operation: row.operation, availableAt: row.availableAt, maxAttempts: row.maxAttempts, repair }, query);
      if (!repair) await tx.update(jobOutbox).set({ publishedRevision: row.revision }).where(and(eq(jobOutbox.userId, row.userId), eq(jobOutbox.id, row.id), eq(jobOutbox.revision, row.revision)));
    }
    const last = rows.at(-1);
    return { count: rows.length, cursor: rows.length === batchSize && last ? { at: last.cursorAt, id: last.id } : null };
  });
}

import { and, asc, eq, inArray, isNull, lt, sql } from "drizzle-orm";
import { alias } from "drizzle-orm/pg-core";
import type { Db } from "../client.ts";
import { events, runs, threads } from "../schema.ts";
import { lockThreadForWrite } from "./threads.ts";

const earlier = alias(events, "earlier_text_delta");

/** Reclaims rows while preserving the entire text and both original cursor positions. */
export async function compactExpiredTextDeltas(db: Db, retentionDays: number): Promise<number> {
  if (!Number.isInteger(retentionDays) || retentionDays < 1 || retentionDays > 36_500) {
    throw new Error("Invalid event delta retention");
  }
  const candidates = await db.select({ before: earlier, after: events, userId: threads.userId })
    .from(events)
    .innerJoin(earlier, and(eq(earlier.threadId, events.threadId), eq(earlier.runId, events.runId), eq(earlier.seq, sql`${events.seq} - 1`)))
    .innerJoin(runs, and(eq(runs.threadId, events.threadId), eq(runs.id, events.runId)))
    .innerJoin(threads, eq(threads.id, runs.threadId))
    .where(and(eq(runs.status, "completed"), lt(runs.finishedAt, sql`clock_timestamp() - ${retentionDays} * interval '1 day'`),
      eq(earlier.type, "TEXT_MESSAGE_CONTENT"), eq(events.type, "TEXT_MESSAGE_CONTENT"),
      isNull(earlier.compactedTextHead), isNull(events.compactedTextHead),
      sql`jsonb_typeof(${earlier.payload}->'delta') = 'string' and jsonb_typeof(${events.payload}->'delta') = 'string'`,
      sql`octet_length(${earlier.payload}->>'delta') + octet_length(${events.payload}->>'delta') <= 32000`,
      sql`${earlier.payload} - 'delta' = ${events.payload} - 'delta'`))
    .orderBy(asc(runs.finishedAt), asc(events.threadId), asc(events.seq)).limit(100);

  const replaced = new Set<string>();
  for (const { before, after, userId } of candidates) {
    if (replaced.has(before.id)) continue;
    const head = before.payload as { delta: string };
    const tail = after.payload as { delta: string };
    const compacted = await db.transaction(async (tx) => {
      await lockThreadForWrite(tx, { threadId: after.threadId, userId });
      // A second worker can select the same candidates before either worker locks the thread.
      const where = and(eq(events.threadId, after.threadId), inArray(events.id, [before.id, after.id]), isNull(events.compactedTextHead));
      const original = await tx.select({ id: events.id }).from(events).where(where);
      if (original.length !== 2) return false;
      await tx.delete(events).where(where);
      await tx.insert(events).values({
        ...after,
        payload: { ...tail, delta: head.delta + tail.delta },
        compactedTextHead: { id: before.id, createdAt: before.createdAt.toISOString(), length: head.delta.length },
      });
      return true;
    });
    if (compacted) replaced.add(after.id);
  }
  return replaced.size;
}

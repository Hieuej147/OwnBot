import { and, asc, eq, inArray, sql } from "drizzle-orm";
import { inReadOnlyTransaction, type Db } from "../client.ts";
import { runs } from "../schema.ts";
import { requireMembership } from "../scope.ts";
import { loadThreadEventsAfter, maxThreadSeq } from "./events.ts";
import { loadHistoryMessages, loadMessages } from "./messages.ts";
import { getThreadContextReset } from "./history.ts";
import { getLatestRunFailureForThread } from "./runs.ts";

export async function loadEventTailSnapshot(db: Db, input: { userId: string; threadId: string; runId?: string; after?: number; pageReplay?: boolean; includeLastRunFailure?: boolean; historyScope?: "current" | "earlier" }) {
  return inReadOnlyTransaction(db, async (tx) => {
    const thread = await requireMembership(tx, input);
    const [active] = await tx.select({ id: runs.id }).from(runs).where(and(eq(runs.threadId, input.threadId),
      input.runId ? eq(runs.id, input.runId) : inArray(runs.status, ["queued", "leased", "running"])))
      .orderBy(sql`case ${runs.status} when 'running' then 0 when 'leased' then 1 else 2 end`, sql`case when ${runs.executionIntent} -> 'resume' <> 'null'::jsonb then 0 else 1 end`, asc(runs.createdAt), asc(runs.id)).limit(1);
    // History and a fresh connect need the message projection. Cursor connects use the event prefix.
    const rows = input.runId === undefined && input.after === undefined
      ? input.historyScope ? await loadHistoryMessages(tx, input, input.historyScope) : await loadMessages(tx, input) : [];
    const events = input.runId === undefined && input.after !== undefined && !input.pageReplay
      ? await loadThreadEventsAfter(tx, { ...input, afterSeq: input.after }) : [];
    const replayThrough = input.runId === undefined && input.after !== undefined && input.pageReplay
      ? await maxThreadSeq(tx, input) : undefined;
    const reset = input.historyScope ? await getThreadContextReset(tx, input) : undefined;
    const lastRunFailure = input.includeLastRunFailure && !active
      ? await getLatestRunFailureForThread(tx, { ...input, reset }) : undefined;
    return { thread, active, rows, events, replayThrough, lastRunFailure, reset };
  });
}

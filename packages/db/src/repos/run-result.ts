import { and, desc, eq, sql } from "drizzle-orm";
import type { RunStatus } from "@ownbot/contracts";
import type { DbTransaction } from "../client.ts";
import { events, messages } from "../schema.ts";

export const TERMINAL_RUN_STATUSES: readonly RunStatus[] = ["completed", "failed", "cancelled"];

/**
 * The text a finished run hands back to whoever asked for it: its last top-level assistant answer
 * (not a subagent's), cut to `maxCharacters`, or a fixed line for a run with no answer. Shared by
 * the private bot reply and the channel task result so both report a run the same way.
 */
export async function readRunResultText(
  tx: DbTransaction,
  run: { threadId: string; runId: string; status: RunStatus },
  maxCharacters: number,
): Promise<string> {
  const rows = run.status === "completed" ? await tx.select({
    text: sql<string | null>`case when jsonb_typeof(${messages.content}) = 'string'
      then ${messages.content} #>> '{}' else ${messages.content}->>'text' end`,
  }).from(events).innerJoin(messages, and(
    eq(events.threadId, messages.threadId), sql`${events.payload}->>'messageId' = ${messages.id}`,
  )).where(and(
    eq(events.threadId, run.threadId), eq(events.runId, run.runId), eq(events.type, "TEXT_MESSAGE_END"),
    eq(messages.threadId, run.threadId), eq(messages.runId, run.runId), eq(messages.role, "assistant"),
    sql`${events.payload}->>'subagentRunId' is null`,
    sql`${messages.content}->>'subagentRunId' is null`,
  )).orderBy(desc(events.seq)) : [];
  const answer = rows.map(({ text }) => text?.trim()).find((value) => value);
  return answer?.slice(0, maxCharacters).replace(/[\uD800-\uDBFF]$/, "") ||
    (run.status === "completed" ? "The requested run finished without a text result." :
      run.status === "cancelled" ? "The requested run was cancelled." : "The requested run failed.");
}

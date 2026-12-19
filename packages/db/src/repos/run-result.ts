import { and, desc, eq, sql } from "drizzle-orm";
import type { RunStatus } from "@ownbot/contracts";
import type { DbTransaction } from "../client.ts";
import { events, messages } from "../schema.ts";

export const TERMINAL_RUN_STATUSES: readonly RunStatus[] = ["completed", "failed", "cancelled"];

/** The last top-level assistant answer, including any text closed before a failed terminal. */
export async function readRunReplyText(
  tx: DbTransaction,
  run: { threadId: string; runId: string },
  maxCharacters: number,
): Promise<string | undefined> {
  const content = sql<string | null>`case when jsonb_typeof(${messages.content}) = 'string'
      then ${messages.content} #>> '{}' else ${messages.content}->>'text' end`;
  const rows = await tx.select({
    text: content,
  }).from(events).innerJoin(messages, and(
    eq(events.threadId, messages.threadId), sql`${events.payload}->>'messageId' = ${messages.id}`,
  )).where(and(
    eq(events.threadId, run.threadId), eq(events.runId, run.runId), eq(events.type, "TEXT_MESSAGE_END"),
    eq(messages.threadId, run.threadId), eq(messages.runId, run.runId), eq(messages.role, "assistant"),
    sql`${events.payload}->>'subagentRunId' is null`,
    sql`${messages.content}->>'subagentRunId' is null`,
  )).orderBy(desc(events.seq));
  const answer = rows.map(({ text }) => text?.trim()).find((value) => value);
  return answer?.slice(0, maxCharacters).replace(/[\uD800-\uDBFF]$/, "");
}

/** Use a fixed outcome for bot replies and report cards when there is no successful answer. */
export async function readRunResultText(
  tx: DbTransaction,
  run: { threadId: string; runId: string; status: RunStatus },
  maxCharacters: number,
): Promise<string> {
  const answer = run.status === "completed" ? await readRunReplyText(tx, run, maxCharacters) : undefined;
  return answer ||
    (run.status === "completed" ? "The requested run finished without a text result." :
      run.status === "cancelled" ? "The requested run was cancelled." : "The requested run failed.");
}

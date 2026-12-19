import { sql } from "drizzle-orm";
import { PROVIDER_RUN_ERROR_MESSAGES, REMOTE_INTERRUPTED_RUN_ERROR_MESSAGE, REMOTE_UNREACHABLE_RUN_ERROR_MESSAGE, TASK_CONTINUATION_LIMIT, TASK_NO_PROGRESS_LIMIT, type RunStatus, type Task } from "@ownbot/contracts";
import { botWaits, chatQueue, events, externalEffects, jobOutbox, runInterrupts, runs, tasks } from "../schema.ts";

export const LIVE_TASK_RUNS = ["queued", "leased", "running"] as const;

export function taskDisplayStatus(state: Task["state"], waiting: boolean, working: boolean, latest: RunStatus | null): Task["status"] {
  if (state === "saved") return "saved";
  if (state === "done") return "resolved";
  if (waiting) return "needs_input";
  if (working) return "working";
  if (latest === "failed") return "failed";
  return latest === "cancelled" ? "stopped" : "ready_for_review";
}

const activeStatus = sql`${runs.status} in ('queued', 'leased', 'running')`;
export const taskActiveRun = sql<string | null>`(select ${runs.id} from ${runs}
  where ${runs.threadId} = ${tasks.executionThreadId} and ${activeStatus}
  order by case ${runs.status} when 'running' then 0 when 'leased' then 1 else 2 end, ${runs.createdAt} limit 1)`;

export const taskPendingMessage = sql<string | null>`coalesce(
  (case ${tasks.continuationPause}
    when 'limit' then ${`This task has run ${TASK_CONTINUATION_LIMIT} times on its own. Reply to let it go on.`}
    when 'no_progress' then ${`The last ${TASK_NO_PROGRESS_LIMIT} runs made no progress. Reply with what to do next.`} end),
  (select coalesce(nullif(${runInterrupts.question}->0->>'question', ''),
    ${runInterrupts.confirmBlock}->>'title', ${runInterrupts.secretPrompt}->>'label', case
      when ${runInterrupts.kind} = 'hand_off' then coalesce(${runInterrupts.handOffReason}, 'Take over to continue')
      when ${runInterrupts.kind} in ('approval_required', 'remote_approval')
        then concat('Approve ', coalesce(${runInterrupts.originalToolName}, replace(${externalEffects.tool}, '_', ' '), 'the requested action'))
      else 'Answer the bot to continue' end)
    from ${runInterrupts} left join ${externalEffects} on ${externalEffects.id} = ${runInterrupts.effectId}
    and ${externalEffects.userId} = ${runInterrupts.userId} and ${externalEffects.threadId} = ${runInterrupts.threadId}
    where ${runInterrupts.userId} = ${tasks.userId}
    and ${runInterrupts.threadId} = ${tasks.executionThreadId} and ${runInterrupts.status} = 'pending'
    and ${runInterrupts.expiresAt} > now() order by ${runInterrupts.createdAt}, ${runInterrupts.id} limit 1),
  (select ${botWaits.note} from ${botWaits} where ${botWaits.userId} = ${tasks.userId}
    and ${botWaits.requestThreadId} = ${tasks.executionThreadId}
    order by ${botWaits.createdAt}, ${botWaits.id} limit 1),
  (select 'Take over to continue' from ${runs} where ${runs.threadId} = ${tasks.executionThreadId}
    and ${runs.status} = 'waiting_takeover' limit 1))`;

const taskStartPending = sql<boolean>`exists (select 1 from ${jobOutbox}
  where ${jobOutbox.userId} = ${tasks.userId} and ${jobOutbox.operation} = 'enqueue'
  and ${jobOutbox.key} = ${tasks.userId}::text || ':task.start:' || ${tasks.id}::text)`;

/** A request to a teammate is open until its answer starts a turn here, or no answer can come any more. */
const taskTeammatePending = sql<boolean>`exists (select 1 from bot_deliveries delivery
  where delivery.user_id = ${tasks.userId} and (
    (delivery.recipient_thread_id = ${tasks.executionThreadId} and delivery.status = 'queued')
    or (delivery.source_thread_id = ${tasks.executionThreadId} and delivery.expects_reply and delivery.interrupted_at is null
      and not exists (select 1 from bot_deliveries answer
        where answer.user_id = delivery.user_id and answer.reply_to_message_id = delivery.id)
      and (delivery.status = 'queued'
        or (delivery.status = 'admitted' and (
          exists (select 1 from runs run where run.thread_id = delivery.recipient_thread_id and run.id = delivery.recipient_run_id
            and run.status not in ('completed', 'failed', 'cancelled'))
          or exists (select 1 from job_outbox job where job.user_id = delivery.user_id and job.operation = 'enqueue'
            and job.job->>'name' = 'bot.reply' and job.job->'payload'->>'deliveryId' = delivery.id::text)))))))`;

export const taskWorkPending = sql<boolean>`${tasks.continueAt} is not null or ${taskStartPending} or ${taskTeammatePending} or exists (select 1 from ${chatQueue}
  where ${chatQueue.userId} = ${tasks.userId} and ${chatQueue.threadId} = ${tasks.executionThreadId}
    and ${chatQueue.status} in ('queued', 'steering'))`;

export const taskLatestRunId = sql<string | null>`(select ${runs.id} from ${runs}
  where ${runs.threadId} = ${tasks.executionThreadId}
  order by (select ${events.seq} from ${events} where ${events.threadId} = ${runs.threadId}
    and ${events.runId} = ${runs.id} and ${events.type} = 'RUN_STARTED' order by ${events.seq} limit 1) desc nulls last,
    ${runs.createdAt} desc, ${runs.id} desc limit 1)`;

export function taskCanNotify(runId: string | ReturnType<typeof sql>) {
  return sql<boolean>`${tasks.state} = 'open' and ${tasks.archivedAt} is null
    and ${taskLatestRunId} = ${runId} and ${taskActiveRun} is null
    and ${taskPendingMessage} is null and not (${taskWorkPending})`;
}

export function taskFailureReason(code: string | null, message: string | null) {
  switch (code) {
    case "provider":
      if (message === PROVIDER_RUN_ERROR_MESSAGES.mcpLoad) return "The bot could not connect to one of its tools.";
      if (message === PROVIDER_RUN_ERROR_MESSAGES.notInstalled) return "The bot’s provider is missing from the host.";
      return Object.values(PROVIDER_RUN_ERROR_MESSAGES).find((known) => known === message) ?? "something went wrong during the run";
    case "interrupted": return "The host stopped during the run.";
    case "timeout": return "The run took longer than the time limit.";
    case "remote":
      if (message === REMOTE_INTERRUPTED_RUN_ERROR_MESSAGE || message === REMOTE_UNREACHABLE_RUN_ERROR_MESSAGE) return message;
      return "The bot’s external agent could not finish.";
    case "refused": return "Host settings blocked the bot’s external agent.";
    case "sandbox_busy": return "The bot was busy with other work.";
    default: return "something went wrong during the run";
  }
}

export function plainTaskPreview(text: string | null, limit = 160, firstSentence = false): string | null {
  const line = text?.replace(/!?\[([^\]]*)\]\([^\n)]*\)/g, "$1").replace(/<\/?[a-z][^>]*>/gi, "")
    .replace(/(^|\n)\s{0,3}(?:#{1,6}|>|[-+*])\s+/g, "$1")
    .replace(/(?<![\p{L}\p{N}_])(_{1,2})(?![\s_])(.+?)(?<![\s_])\1(?![\p{L}\p{N}_])/gu, "$2")
    .replace(/[*`~]/g, "").replace(/[\p{Cc}\p{Bidi_Control}\s]+/gu, " ").trim() ?? "";
  const preview = firstSentence ? line.match(/^.*?(?:[.!?](?=\s|$)|[。！？])/u)?.[0] ?? line : line;
  return preview.slice(0, limit).replace(/[\uD800-\uDBFF]$/, "").trimEnd() || null;
}

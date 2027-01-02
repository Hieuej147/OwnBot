import { toAgUiMessage } from "@ownbot/core";
import {
  type Db,
  type DbTransaction,
  type Event,
  type Message,
  getThreadContextReset,
  getLatestRunFailureForThread,
  listRunningRunIds,
  loadMessages,
  loadHistoryMessages,
  loadThreadEventsAfter,
  requireMembership,
} from "@ownbot/db";

export interface ThreadScope {
  threadId: string;
  userId: string;
}

/**
 * Names the run playing on the thread now (a connect attaches to it here), null when none. Called
 * once the database was read and before the result is built, so a run that ended or started while
 * reading is either the one named or read again: never both, never neither.
 */
export type SettleRun = () => string | null;

/**
 * The rows without what the runs `runIds` wrote themselves: their assistant and
 * reasoning messages and the tool messages answering those messages' calls. A tool message of a run
 * answering a call of an earlier run (a resume after an approval) stays. The head moves up to the
 * last message kept.
 */
export function withoutRuns<T extends Message>(
  rows: readonly T[],
  headId: string | null,
  runIds: ReadonlySet<string>,
): { rows: T[]; headId: string | null } {
  const dropped = new Set<string>();
  const calls = new Set<string>();
  const ofRuns = (row: Message): boolean => row.runId !== null && runIds.has(row.runId);
  for (const row of rows) {
    if ((row.role !== "assistant" && row.role !== "reasoning") || !ofRuns(row)) continue;
    dropped.add(row.id);
    const message = toAgUiMessage(row);
    if (message?.role === "assistant") for (const call of message.toolCalls ?? []) calls.add(call.id);
  }
  for (const row of rows) {
    if (row.role !== "tool" || !ofRuns(row)) continue;
    const message = toAgUiMessage(row);
    if (message?.role === "tool" && calls.has(message.toolCallId)) dropped.add(row.id);
  }
  const parents = new Map(rows.map((row) => [row.id, row.parentId]));
  const kept = (id: string | null) => {
    while (id !== null && dropped.has(id)) id = parents.get(id) ?? null;
    return id;
  };
  // A message steered into the running turn stays, but its parent is a dropped reply: it hangs off
  // the last message before the run so the branch still reaches the rest of the history.
  const shown = rows.flatMap((row) => dropped.has(row.id) ? []
    : row.parentId !== null && dropped.has(row.parentId) ? [{ ...row, parentId: kept(row.parentId) }] : [row]);
  return { rows: shown, headId: kept(headId) };
}

type Read<T> = (tx: DbTransaction) => Promise<T>;

/** Reads `read` and the thread's running runs at one instant. Throws IsolationError when the thread is not the user's. */
async function snapshot<T>(db: Db, scope: ThreadScope, read: Read<T>) {
  return db.transaction(
    async (tx) => {
      const thread = await requireMembership(tx, scope);
      const [value, running] = await Promise.all([read(tx), listRunningRunIds(tx, scope)]);
      return { thread, value, running };
    },
    { isolationLevel: "repeatable read", accessMode: "read only" },
  );
}

/** Reads, settles the run, and reads once more when a run that was running is no longer the one playing. */
async function settled<T>(db: Db, scope: ThreadScope, read: Read<T>, settle: SettleRun) {
  let result = await snapshot(db, scope, read);
  const runId = settle();
  if (result.running.some((id) => id !== runId)) result = await snapshot(db, scope, read);
  const excluded = new Set(result.running);
  if (runId !== null) excluded.add(runId);
  return { ...result, runId, excluded };
}

/**
 * The thread's history before the run playing on it, with that run's id (null
 * when none plays). Throws IsolationError when the thread is not the user's.
 */
export async function historyBeforeRun(
  db: Db,
  scope: ThreadScope,
  settle: SettleRun,
  includeLastRunFailure = false,
  historyScope?: "current" | "earlier",
) {
  const result = await settled(db, scope, async (tx) => {
    const reset = historyScope ? await getThreadContextReset(tx, scope) : undefined;
    return {
      rows: historyScope ? await loadHistoryMessages(tx, scope, historyScope) : await loadMessages(tx, scope),
      lastRunFailure: includeLastRunFailure ? await getLatestRunFailureForThread(tx, { ...scope, reset }) : undefined,
      reset,
    };
  }, settle);
  return {
    ...withoutRuns(result.value.rows, result.thread.headMessageId, result.excluded),
    runId: result.runId,
    reset: result.value.reset,
    lastRunFailure: result.excluded.size === 0 ? result.value.lastRunFailure : undefined,
  };
}

/**
 * The thread's stored events after `afterSeq` but those of the run playing on it, which a connect
 * replays from its RUN_STARTED (and of a run still running elsewhere), with the playing run's id.
 * Throws IsolationError when the thread is not the user's.
 */
export async function eventsBeforeRun(
  db: Db,
  scope: ThreadScope & { afterSeq: number },
  settle: SettleRun,
): Promise<{ events: Event[]; runId: string | null }> {
  const result = await settled(db, scope, (tx) => loadThreadEventsAfter(tx, scope), settle);
  return {
    events: result.value.filter((row) => row.runId === null || !result.excluded.has(row.runId)),
    runId: result.runId,
  };
}

/** The branch of `rows` ending at `headId`, root first. */
export function branchTo(rows: readonly Message[], headId: string | null): Message[] {
  const byId = new Map(rows.map((row) => [row.id, row]));
  const branch: Message[] = [];
  for (let row = headId === null ? undefined : byId.get(headId); row; row = row.parentId === null ? undefined : byId.get(row.parentId)) {
    branch.push(row);
  }
  return branch.reverse();
}

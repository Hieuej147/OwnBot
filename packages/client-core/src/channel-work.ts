import type { ChannelTask } from "@ownbot/contracts";
import { isOpenTask } from "./channel-tasks.ts";

/**
 * The group page shows who is working, which replies members are waiting for, and which runs
 * a single Stop ends.
 */

/** The bots whose run is going now, each once, in the order their work started. A run that waits for the person is not "working". */
export function workingBots(tasks: readonly ChannelTask[]): string[] {
  const running = tasks.filter((task) => task.status === "admitted" && !task.waitingForPerson);
  return [...new Set(running.map((task) => task.recipientBotId))];
}

/**
 * Most replies one group page streams at once. Each takes one of the few event streams a user may
 * hold, and the user's chats need theirs too.
 */
export const LIVE_DRAFT_LIMIT = 3;

/** A running reply the group page streams. */
/** `runStartedAt`: the run's start on the host in milliseconds, when the task list knows it. */
export interface LiveDraftTarget { id: string; recipientBotId: string; executionThreadId: string; runId: string; waitingForPerson?: boolean; runStartedAt?: number }

/** The replies the group page streams, giving active work the first slots and following the oldest requests first. */
export function liveDraftTargets(tasks: readonly ChannelTask[]): LiveDraftTarget[] {
  return tasks
    .filter((task) => task.status === "admitted" && task.runId !== null && task.executionThreadId !== null)
    .sort((left, right) => Number(left.waitingForPerson) - Number(right.waitingForPerson) || left.request.seq - right.request.seq)
    .slice(0, LIVE_DRAFT_LIMIT)
    .map((task) => ({
      id: task.id, recipientBotId: task.recipientBotId, executionThreadId: task.executionThreadId!, runId: task.runId!, waitingForPerson: task.waitingForPerson,
      ...(task.runStartedAt ? { runStartedAt: Date.parse(task.runStartedAt) } : {}),
    }));
}

/** "Writer is working","Writer and Editor are working", "A, B and C are working". */
export function workingSentence(names: readonly string[]): string {
  if (names.length === 0) return "";
  // Written out because the mobile engine has no Intl.ListFormat.
  const list = names.length < 3 ? names.join(" and ") : `${names.slice(0, -1).join(", ")}, and ${names.at(-1)}`;
  return `${list} ${names.length === 1 ? "is" : "are"} working`;
}

export type AwaitingState = "asked" | "working" | "replied" | "failed";
export interface AwaitingRow { taskId: string; botId: string; state: AwaitingState; request: string; waitingForPerson: boolean; reply: boolean }
export interface AwaitingGroup { parentTaskId: string; askerBotId: string | null; rows: AwaitingRow[] }

function awaitingState(task: ChannelTask): AwaitingState {
  if (task.status === "queued") return "asked";
  if (task.status === "admitted") return "working";
  return task.status === "completed" ? "replied" : "failed";
}

/**
 * The answers a member waits for: the parts it gave and the replies it sent other members, while
 * any of them is still open. When the last one ends the member reads the answers, and the group of rows goes.
 */
export function awaitingReplies(tasks: readonly ChannelTask[]): AwaitingGroup[] {
  const byParent = new Map<string, ChannelTask[]>();
  for (const task of tasks) {
    if ((task.kind !== "subtask" && task.kind !== "reply") || !task.parentTaskId) continue;
    byParent.set(task.parentTaskId, [...(byParent.get(task.parentTaskId) ?? []), task]);
  }
  return [...byParent].filter(([, given]) => given.some((task) => isOpenTask(task.status))).map(([parentTaskId, given]) => ({
    parentTaskId,
    askerBotId: given[0]!.requestedByBotId,
    rows: given.map((task) => ({ taskId: task.id, botId: task.recipientBotId, state: awaitingState(task), request: task.request.text, waitingForPerson: task.waitingForPerson, reply: task.kind === "reply" })),
  }));
}

/**
 * The tasks one Stop names so that every open run ends: for each open task, the top task above it
 * that the page knows. Stopping a task stops the work under it, so one stop per top is enough.
 */
export function stopTargets(tasks: readonly ChannelTask[]): string[] {
  const byId = new Map(tasks.map((task) => [task.id, task]));
  const tops = new Set<string>();
  for (const task of tasks) {
    if (!isOpenTask(task.status)) continue;
    let top = task;
    const seen = new Set([top.id]);
    for (let parent = top.parentTaskId ? byId.get(top.parentTaskId) : undefined; parent && !seen.has(parent.id); parent = parent.parentTaskId ? byId.get(parent.parentTaskId) : undefined) {
      seen.add(parent.id);
      top = parent;
    }
    tops.add(top.id);
  }
  return [...tops];
}

export interface PausedGroup { top: ChannelTask; botIds: string[]; taskIds: string[] }

/**
 * Work paused at the assignment limit, one card per tree: the top paused
 * task the page knows, which Continue and Cancel act on for the whole tree, and every paused bot.
 */
export function pausedGroups(tasks: readonly ChannelTask[]): PausedGroup[] {
  const paused = new Map(tasks.filter((task) => task.status === "paused").map((task) => [task.id, task]));
  const groups = new Map<string, PausedGroup>();
  for (const task of paused.values()) {
    let top = task;
    const seen = new Set([top.id]);
    for (let parent = top.parentTaskId ? paused.get(top.parentTaskId) : undefined; parent && !seen.has(parent.id); parent = parent.parentTaskId ? paused.get(parent.parentTaskId) : undefined) {
      seen.add(parent.id);
      top = parent;
    }
    const group = groups.get(top.id) ?? { top, botIds: [], taskIds: [] };
    if (!group.botIds.includes(task.recipientBotId)) group.botIds.push(task.recipientBotId);
    group.taskIds.push(task.id);
    groups.set(top.id, group);
  }
  return [...groups.values()];
}

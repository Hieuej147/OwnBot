import type { RunActivitySource, ThreadRunActivity } from "@ownbot/contracts";
import { RUN_DONE_MS } from "./run-completion.ts";

/** Every avatar motion. Web and mobile draw each of them. */
export const AVATAR_STATES = [
  "idle", "thinking", "working", "waiting", "rate-limited", "failed",
  "done", "hatch", "asleep", "new-message", "routine", "handoff",
] as const;
export type AvatarState = (typeof AVATAR_STATES)[number];

/** How long a one-shot motion plays before the avatar goes back to its resting motion. */
export const ONE_SHOT_MS = { done: RUN_DONE_MS, hatch: 2_400, "new-message": 900 } as const;

/** A bot with no activity for this long falls asleep. */
export const SLEEP_AFTER_MS = 24 * 60 * 60 * 1_000;

/** What one queued or running run is doing. */
export interface RunMotionState {
  /** No part yet and the run waits for a worker. */
  queued?: boolean | undefined;
  /** An approval, question, or confirmation waits for the person. */
  waiting?: boolean | undefined;
  /** The provider asked the run to retry (429). */
  retry?: boolean | undefined;
  /** Text, reasoning, or a tool call has arrived. */
  hasParts: boolean;
  /** A tool that passes work to a bot, a task, or a group is running. */
  handoff?: boolean | undefined;
  source?: RunActivitySource | undefined;
}

/** What a bot or one of its chats is doing. One-shot flags hold for ONE_SHOT_MS. */
export interface AvatarMotionState {
  run?: RunMotionState | undefined;
  /** The person must act (an approval or question) outside a live run too. */
  waiting?: boolean | undefined;
  /** The latest run failed and nothing newer replaced it. */
  failure?: "rate-limit" | "failed" | undefined;
  completed?: boolean | undefined;
  created?: boolean | undefined;
  newMessage?: boolean | undefined;
  asleep?: boolean | undefined;
}

export type RunMotion = Extract<AvatarState, "thinking" | "working" | "waiting" | "rate-limited" | "handoff" | "routine">;

/** A run that answers another bot hands off until its own output starts. */
export function runHandsOff(run: RunMotionState): boolean {
  return !!run.handoff || (run.source === "handoff" && !run.hasParts);
}

/** The motion of one queued or running run: the status line and every avatar of it use this. */
export function runMotion(run: RunMotionState): RunMotion {
  if (run.retry) return "rate-limited";
  if (run.waiting || (run.queued && !run.hasParts)) return "waiting";
  if (runHandsOff(run)) return "handoff";
  if (run.source === "routine") return "routine";
  return run.hasParts ? "working" : "thinking";
}

/**
 * The one motion of a bot or chat avatar. A person who must act comes first, then a failure that
 * nothing replaced, then Hatch and New message (both short), then the live run, then Done once,
 * then Asleep after a day without activity.
 */
export function avatarMotion(state: AvatarMotionState): AvatarState {
  if (state.waiting) return "waiting";
  if (state.failure) return state.failure === "rate-limit" ? "rate-limited" : "failed";
  if (state.created) return "hatch";
  if (state.newMessage) return "new-message";
  if (state.run) return runMotion(state.run);
  if (state.completed) return "done";
  return state.asleep ? "asleep" : "idle";
}

/** The failure kind an avatar shows for a run error: a rate limit or any other failure. */
export function runFailure(kind: string | undefined): AvatarMotionState["failure"] {
  return kind === undefined ? undefined : kind === "rate-limit" ? "rate-limit" : "failed";
}

export function isAsleep(lastActivityAt: string | null, now: number): boolean {
  return lastActivityAt !== null && now - Date.parse(lastActivityAt) > SLEEP_AFTER_MS;
}

/** A polled completion this recent still plays Done; older ones ended before the client saw them. */
export function freshlyCompleted(chat: ThreadRunActivity, now: number): boolean {
  return chat.completedAt !== null && now - Date.parse(chat.completedAt) <= FRESH_COMPLETION_MS;
}
const FRESH_COMPLETION_MS = 10_000;

/** The polled state of a chat that is not open. */
export function chatMotionState(chat: ThreadRunActivity): AvatarMotionState {
  return { run: chat.run ?? undefined, waiting: chat.waiting, failure: chat.failure ?? undefined };
}

/**
 * One state for a bot with several chats, newest first: a chat that waits for the person, then a
 * running chat, then a queued one, then the newest chat's result.
 */
export function botMotionState(chats: readonly AvatarMotionState[]): AvatarMotionState {
  return chats.find((chat) => chat.waiting || chat.run?.waiting)
    ?? chats.find((chat) => chat.run && !chat.run.queued)
    ?? chats.find((chat) => chat.run)
    ?? chats[0]
    ?? {};
}

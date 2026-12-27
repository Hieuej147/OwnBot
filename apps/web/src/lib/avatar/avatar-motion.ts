import type { BotRunActivity } from "@ownbot/contracts";
import { MOTIONS, type AvatarState } from "./engine/motions";
import type { RunErrorKind } from "@ownbot/client-core";

export interface AvatarMotion {
  id: AvatarState;
  label: string;
  /** What the motion is for; shown in the Appearance studio. */
  use: string;
}

/** The avatar motions, one per state the engine draws (lib/avatar-engine/motions.ts), in the order the studio lists them. */
export const AVATAR_MOTIONS: readonly AvatarMotion[] = [
  { id: "idle", label: "Idle", use: "Nothing to do" },
  { id: "thinking", label: "Thinking", use: "Reading your message" },
  { id: "working", label: "Working", use: "Writing the answer" },
  { id: "waiting", label: "Waiting", use: "Needs your approval or answer" },
  { id: "rate-limited", label: "Rate limited", use: "Too many requests for now" },
  { id: "failed", label: "Failed", use: "The run failed" },
  { id: "done", label: "Done", use: "Run completed, plays once" },
  { id: "hatch", label: "Hatch", use: "A new bot, plays once" },
  { id: "asleep", label: "Asleep", use: "No activity for a day" },
  { id: "new-message", label: "New message", use: "A message arrived while closed, plays once" },
  { id: "routine", label: "Routine", use: "Running a routine" },
  { id: "handoff", label: "Handoff", use: "Handing work to another bot" },
];

export type AvatarMotionId = AvatarState;

type OneShot = "done" | "hatch" | "new-message";

/**
 * How long a one-shot motion plays before the avatar goes back to its resting motion: the length of
 * the engine motion. A timer ends it (use-bot-motion.ts), also under reduced motion.
 */
export const ONE_SHOT_MS: Readonly<Record<OneShot, number>> = {
  done: MOTIONS.done.once! * 1000,
  hatch: MOTIONS.hatch.once! * 1000,
  "new-message": MOTIONS["new-message"].once! * 1000,
};

/** A bot with no activity for this long falls asleep. */
export const SLEEP_AFTER_MS = 24 * 60 * 60 * 1_000;

/** What the open chat's run is doing. */
export type RunPhase = "idle" | "thinking" | "streaming";

export interface AvatarMotionState {
  /** `thinking`: the run started and no assistant text has arrived; `streaming`: text is arriving. */
  phase: RunPhase;
  /** The failure shown for the open chat (RunErrorNotice), or null. */
  failure: RunErrorKind | null;
  /** The bot is waiting for the user to approve a tool call or answer a question. */
  waitingApproval: boolean;
  /** Polled run state when the bot has no live activity in the open chat. */
  backgroundActivity?: BotRunActivity;
  /** A run completed a moment ago (Done is still playing). */
  justCompleted: boolean;
  /** The bot was created in this tab a moment ago (Hatch is still playing). */
  justCreated: boolean;
  /** When the bot's latest message was written (bots.lastActivityAt); null without one. */
  lastActivityAt: string | null;
  /** Date.now() at the time of the call. */
  now: number;
}

/**
 * Waiting and live failures take priority. A new bot plays Hatch before its welcome run's
 * activity. The open chat otherwise supplies Thinking or Working, and other bots use polled
 * activity. A live completion plays Done once before a polled failure.
 * New message plays separately when a message arrives in a closed chat.
 */
export function avatarMotion(state: AvatarMotionState): AvatarMotionId {
  if (state.waitingApproval) return "waiting";
  if (state.failure) return state.failure === "rate-limit" ? "rate-limited" : "failed";
  if (state.justCreated && (state.backgroundActivity?.running || !state.backgroundActivity?.lastFailure)) return "hatch";
  if (state.phase === "thinking") return "thinking";
  if (state.phase === "streaming") return "working";
  if (state.backgroundActivity?.running) return state.backgroundActivity.running;
  if (state.justCompleted) return "done";
  if (state.backgroundActivity?.lastFailure) return state.backgroundActivity.lastFailure === "rate-limit" ? "rate-limited" : "failed";
  if (state.lastActivityAt !== null && state.now - Date.parse(state.lastActivityAt) > SLEEP_AFTER_MS) return "asleep";
  return "idle";
}

export interface MotionStateRow {
  when: string;
  motion: string;
  where: string;
  /** False for motions that only the studio can preview until the feature behind them exists. */
  live: boolean;
}

/** The state → motion table of the studio. */
export const MOTION_STATES: readonly MotionStateRow[] = [
  { when: "Idle", motion: "Idle", where: "Chat header and empty chat", live: true },
  { when: "Run started, before output", motion: "Thinking", where: "Run status line", live: true },
  { when: "Tool or text work", motion: "Working", where: "Run status line", live: true },
  { when: "Waiting for input or a worker", motion: "Waiting", where: "Run status line", live: true },
  { when: "Provider retry (429)", motion: "Rate limited", where: "Run status line", live: true },
  { when: "Run failed or stopped with an error", motion: "Failed", where: "Run error notice", live: true },
  { when: "Run completed", motion: "Done", where: "Run status line, once", live: true },
  { when: "Inactive for 24 h", motion: "Asleep", where: "Chat header and empty chat", live: true },
  { when: "Bot created", motion: "Hatch, then Idle", where: "Chat header and empty chat", live: true },
  { when: "Message while closed", motion: "New message", where: "Sidebar", live: true },
  { when: "Running a routine", motion: "Routine", where: "Run status line", live: true },
  { when: "Passing work to a bot or starting a task", motion: "Handoff", where: "Run status line", live: true },
];

import type { AvatarState } from "@ownbot/client-core";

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
  { id: "working", label: "Working", use: "Using tools or writing the answer" },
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

export interface MotionStateRow {
  when: string;
  motion: string;
  where: string;
  /** False for motions that only the studio can preview until the feature behind them exists. */
  live: boolean;
}

/**
 * The state → motion table of the studio. client-core avatarMotion chooses every motion; the
 * header avatar holds a still frame while the status line or error notice plays the same motion.
 */
export const MOTION_STATES: readonly MotionStateRow[] = [
  { when: "Nothing to do", motion: "Idle", where: "Every bot and chat avatar", live: true },
  { when: "Run started, before any output", motion: "Thinking", where: "Status line, header, sidebar, chat rows, app", live: true },
  { when: "Text, reasoning or a tool is arriving", motion: "Working", where: "Header, sidebar, chat rows, app; the status line names the tool", live: true },
  { when: "Needs your approval or answer, or waits for a worker", motion: "Waiting", where: "Status line, header, sidebar, chat rows, app", live: true },
  { when: "Provider retry (429), or the run failed on a rate limit", motion: "Rate limited", where: "Status line or error notice, header, sidebar, chat rows, app", live: true },
  { when: "Run failed (a stop is no failure)", motion: "Failed", where: "Run error notice, header, sidebar, chat rows, app", live: true },
  { when: "Run completed", motion: "Done", where: "Status line, header, sidebar, chat rows, app, once", live: true },
  { when: "No message for more than 24 h", motion: "Asleep", where: "Header, empty chat, sidebar bot row, app bot row", live: true },
  { when: "Bot created in this tab", motion: "Hatch, then Idle", where: "Header, empty chat, sidebar bot row", live: true },
  { when: "A message arrived while the chat was closed", motion: "New message", where: "Sidebar bot row, once", live: true },
  { when: "Running a routine or a routine task", motion: "Routine", where: "Status line, header, sidebar, chat rows, app", live: true },
  { when: "Messaging a bot, starting a task, giving group work, or answering a bot before output", motion: "Handoff", where: "Status line, header, sidebar, chat rows, app", live: true },
];

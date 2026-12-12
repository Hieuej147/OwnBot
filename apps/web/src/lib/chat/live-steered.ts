import { BotMessageViewSchema, type BotMessageView } from "@ownbot/contracts";

/** The frame a CLI run writes once its provider took a message into the turn. */
export const STEERED_MESSAGE_EVENT = "ownbot.steered";

function readSteered(value: unknown): Omit<LiveSteeredMessage, "runId"> | null {
  const fields = (value ?? {}) as { messageId?: unknown; text?: unknown; botMessage?: unknown };
  if (typeof fields.messageId !== "string" || typeof fields.text !== "string") return null;
  const message = { messageId: fields.messageId, text: fields.text };
  if (fields.botMessage === undefined) return message;
  const botMessage = BotMessageViewSchema.safeParse(fields.botMessage);
  return botMessage.success ? { ...message, botMessage: botMessage.data } : null;
}

/** A message the running turn took in, shown until the run is reloaded. */
export interface LiveSteeredMessage {
  messageId: string;
  runId: string;
  text: string;
  botMessage?: BotMessageView;
}

const byThread = new Map<string, readonly LiveSteeredMessage[]>();
const listeners = new Set<() => void>();
const EMPTY: readonly LiveSteeredMessage[] = [];

function changed() {
  for (const listener of listeners) listener();
}

/** Notes a `ownbot.steered` CUSTOM frame of a live run; any other frame is ignored. */
export function noteSteeredFrame(threadId: string, runId: string, event: { type: string; name?: unknown; value?: unknown }): boolean {
  if (event.type !== "CUSTOM" || event.name !== STEERED_MESSAGE_EVENT) return false;
  const steered = readSteered(event.value);
  if (!steered) return false;
  const current = byThread.get(threadId) ?? EMPTY;
  if (current.some((message) => message.messageId === steered.messageId)) return false;
  byThread.set(threadId, [...current, { ...steered, runId }]);
  changed();
  return true;
}

/** Forgets the run's live steered messages once its history (which holds them) is shown. */
export function clearLiveSteered(threadId: string | undefined, runId?: string): void {
  if (!threadId) return;
  const current = byThread.get(threadId);
  if (!current) return;
  const kept = runId ? current.filter((message) => message.runId !== runId) : [];
  if (kept.length === current.length) return;
  if (kept.length) byThread.set(threadId, kept);
  else byThread.delete(threadId);
  changed();
}

export function liveSteered(threadId: string | undefined): readonly LiveSteeredMessage[] {
  return (threadId && byThread.get(threadId)) || EMPTY;
}

export function subscribeLiveSteered(listener: () => void): () => void {
  listeners.add(listener);
  return () => listeners.delete(listener);
}

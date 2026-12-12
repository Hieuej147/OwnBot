import { CHANNEL_TASK_OPEN_STATUSES, type ChannelMessage, type ChannelMessageTask, type ChannelRoutingState, type ChannelTaskStatus } from "@ownbot/contracts";
import { ApiError } from "../../api/client";

/**
 * One press of Send: its operation id travels with every retry of the same text and reply, so the
 * server stores the message (and starts its tasks) once. Other content is another message, with a
 * new id.
 */
export interface SendAttempt { operationId: string; text: string; replyToMessageId: string | null }

export function sendAttempt(previous: SendAttempt | null, draft: { text: string; replyToMessageId: string | null }, newId: () => string = () => crypto.randomUUID()): SendAttempt {
  if (previous && previous.text === draft.text && previous.replyToMessageId === draft.replyToMessageId) return previous;
  return { operationId: newId(), ...draft };
}

export function isOpenTask(status: ChannelTaskStatus): boolean {
  return (CHANNEL_TASK_OPEN_STATUSES as readonly ChannelTaskStatus[]).includes(status);
}

/**
 * What the contract says about a task, and no more: "admitted" means the bot's run was accepted;
 * the page says "Waiting for you" only when the server reports the run waits for the person.
 */
export function taskStatusText(task: Pick<ChannelMessageTask, "status" | "discardReason"> & { waitingForPerson?: boolean }): string {
  switch (task.status) {
    case "queued": return "Queued";
    case "admitted": return task.waitingForPerson ? "Waiting for you" : "Working";
    case "completed": return task.discardReason === "result_unwritable" ? "Finished, but the bot can no longer post here" : "Answered";
    case "failed": return task.discardReason === "result_unwritable" ? "Failed; the bot can no longer post here" : "Failed";
    case "cancelled": return task.discardReason === "result_unwritable" ? "Stopped; the bot can no longer post here" : "Stopped";
    case "discarded":
      return task.discardReason === "stopped" ? "Stopped before it started"
        : task.discardReason === "channel_archived" ? "Not sent: the group was archived"
        : "Not sent: the bot is no longer an active member";
    case "paused": return "Paused at the assignment limit";
  }
}

/** How the server routed a person's message, for the line under it; null when nothing needs saying. */
export function routingText(routing: ChannelRoutingState | null, hasMembers: boolean): string | null {
  switch (routing) {
    case "lead_pending": return "The lead is choosing who answers…";
    case "note": return hasMembers ? "No bot was asked. Mention a bot with @ to ask it." : null;
    default: return null;
  }
}

/** History pages newest page first (as loaded) → one list, oldest first, each message once. */
export function historyMessages(pages: readonly { messages: readonly ChannelMessage[] }[] | undefined): ChannelMessage[] {
  const byId = new Map<string, ChannelMessage>();
  for (const page of pages ?? []) for (const message of page.messages) byId.set(message.id, message);
  return [...byId.values()].sort((left, right) => left.seq - right.seq);
}

const ERRORS: Readonly<Record<string, string>> = {
  not_found: "This group or bot no longer exists.",
  not_channel_member: "That bot is not a member of this group.",
  bot_archived: "That bot is archived.",
  bot_not_local: "Only built-in bots can take part in groups.",
  channel_member_limit: "This group already has the most bots it can hold.",
  operation_conflict: "This message was already sent with different content. Send it again as a new message.",
  channel_archived: "This group is archived. Restore it to write here.",
  reply_not_found: "The message you replied to is no longer here.",
  lead_not_member: "The lead must be a bot of this group.",
  task_ended: "This task already ended.",
  task_not_stopped: "This work is no longer stopped.",
  already_asked: "That bot was already asked in the same message.",
  lead_required: "This group has no lead to choose who answers. Mention a bot with @, or choose a lead in the group settings.",
};

export function isNotFound(error: unknown): boolean { return error instanceof ApiError && error.status === 404; }

/** A failed channel call, in words. Without an answer from the server, retrying is safe. */
export function channelErrorText(error: unknown): string {
  if (error instanceof ApiError) {
    const code = typeof error.body === "object" && error.body !== null && "error" in error.body ? String(error.body.error) : "";
    return ERRORS[code] ?? (error.status === 400 ? "The server refused this text." : `The server answered ${error.status}. Try again.`);
  }
  return "Could not reach the server. Try again.";
}

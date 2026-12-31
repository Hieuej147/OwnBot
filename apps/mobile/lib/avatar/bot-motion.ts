import { avatarMotion, botMotionState, chatMotionState, freshlyCompleted, isAsleep, type AvatarState } from "@ownbot/client-core";
import type { BotOverview } from "@ownbot/contracts";

/** The motion of one chat row: its own polled run, or Idle (client-core avatarMotion, as on the web). */
export function chatRowMotion(bot: Pick<BotOverview, "activity"> | undefined, threadId: string, now: number): AvatarState {
  const chat = bot?.activity.chats.find((entry) => entry.threadId === threadId);
  return chat ? avatarMotion({ ...chatMotionState(chat), completed: freshlyCompleted(chat, now) }) : "idle";
}

/** The one motion of a bot across its chats, with pending questions and a day without messages. */
export function botRowMotion(bot: Pick<BotOverview, "activity" | "pendingApprovals" | "lastActivityAt">, now: number): AvatarState {
  const state = botMotionState(bot.activity.chats.map(chatMotionState));
  return avatarMotion({
    ...state,
    waiting: state.waiting || bot.pendingApprovals > 0,
    completed: bot.activity.chats.some((chat) => freshlyCompleted(chat, now)),
    asleep: isAsleep(bot.lastActivityAt, now),
  });
}

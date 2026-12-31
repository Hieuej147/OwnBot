import { useCallback, useEffect, useRef, useState } from "react";
import type { Bot } from "../../api/bots";
import { ONE_SHOT_MS, avatarMotion, botMotionState, chatMotionState, isAsleep, type AvatarMotionState } from "@ownbot/client-core";
import type { AvatarMotionId } from "../avatar/avatar-motion";
import type { RunActivity } from "../chat/use-run-activity";

const NONE: ReadonlySet<string> = new Set();

/**
 * Bot ids that stay in the set for `ms` after being added. Timers end them, not animation events,
 * so they also end when prefers-reduced-motion switches the animation off. Adding an id again
 * restarts its time.
 */
function useTimedSet(ms: number): readonly [ReadonlySet<string>, (botIds: readonly string[]) => void] {
  const [ids, setIds] = useState<ReadonlySet<string>>(NONE);
  const timers = useRef(new Map<string, ReturnType<typeof setTimeout>>());

  useEffect(() => {
    const pending = timers.current;
    return () => pending.forEach(clearTimeout);
  }, []);

  const add = useCallback(
    (botIds: readonly string[]) => {
      if (botIds.length === 0) return;
      setIds((current) => new Set([...current, ...botIds]));
      for (const id of botIds) {
        clearTimeout(timers.current.get(id));
        timers.current.set(
          id,
          setTimeout(() => {
            timers.current.delete(id);
            setIds((current) => {
              const rest = new Set(current);
              rest.delete(id);
              return rest;
            });
          }, ms),
        );
      }
    },
    [ms],
  );

  return [ids, add];
}

interface OpenChat extends RunActivity {
  botId: string;
}

type MotionBot = Pick<Bot, "id" | "lastActivityAt" | "pendingApprovals" | "activity">;

/** A polled completion this recent still plays Done; older ones finished before the page saw them. */
const FRESH_COMPLETION_MS = 10_000;

interface BotMotion {
  /** The open chat reports its live run state, and null when it closes. */
  onRunActivity: (botId: string, activity: RunActivity | null) => void;
  /** The open chat of the bot answered the approval it waited for (or sent a message instead). */
  onApprovalAnswered: (botId: string) => void;
  /** A run of the open chat completed: the bot and that chat play Done once. */
  onRunCompleted: (botId: string, threadId: string | undefined) => void;
  /** The bot was created in this tab: its avatar plays Hatch once. */
  onBotCreated: (botId: string) => void;
  /** These bots play New message once, because a message arrived while they were not open. */
  wiggle: (botIds: readonly string[]) => void;
  /** The one motion of the bot's avatar now (client-core avatarMotion). */
  motionFor: (bot: MotionBot, now: number) => AvatarMotionId;
  /** The motion of one chat of the bot: its own run, or Idle. */
  chatMotionFor: (bot: Pick<Bot, "id" | "activity">, threadId: string) => AvatarMotionId;
}

/**
 * Combines the open chat's live run, the polled activity of the other chats, and one-shot motions.
 */
export function useBotMotion(bots: readonly Pick<Bot, "id" | "pendingApprovals" | "activity">[] | undefined): BotMotion {
  const [openChat, setOpenChat] = useState<OpenChat | null>(null);
  const openThreadRef = useRef<string | undefined>(undefined);
  openThreadRef.current = openChat?.threadId;
  const botsRef = useRef(bots);
  botsRef.current = bots;
  // A bot whose open chat just answered its only polled approval skips that stale count until
  // the list changes. With multiple pending approvals, another chat may still need an answer.
  const [answered, setAnswered] = useState<ReadonlySet<string>>(NONE);
  // Once the list reads another count, it has been fetched after the answer: trust it again.
  useEffect(() => {
    setAnswered((current) => {
      const stale = [...current].filter((id) => bots?.find((bot) => bot.id === id)?.pendingApprovals === 1);
      return stale.length === current.size ? current : new Set(stale);
    });
  }, [bots]);
  const [wigglingBotIds, wiggle] = useTimedSet(ONE_SHOT_MS["new-message"]);
  const [completedBotIds, addCompleted] = useTimedSet(ONE_SHOT_MS.done);
  const [completedChatIds, addCompletedChats] = useTimedSet(ONE_SHOT_MS.done);
  const [hatchingBotIds, addHatching] = useTimedSet(ONE_SHOT_MS.hatch);

  // A chat that is not open plays Done once when the poll first sees its fresh completion.
  const seenCompletions = useRef(new Set<string>());
  useEffect(() => {
    const now = Date.now();
    for (const bot of bots ?? []) {
      for (const chat of bot.activity.chats) {
        if (!chat.completedAt || seenCompletions.current.has(chat.runId)) continue;
        seenCompletions.current.add(chat.runId);
        if (chat.threadId === openThreadRef.current || now - Date.parse(chat.completedAt) > FRESH_COMPLETION_MS) continue;
        addCompleted([bot.id]);
        addCompletedChats([chat.threadId]);
      }
    }
  }, [bots, addCompleted, addCompletedChats]);

  const onRunActivity = useCallback((botId: string, activity: RunActivity | null) => {
    setOpenChat((current) => activity ? { botId, ...activity } : current?.botId === botId ? null : current);
  }, []);
  const onApprovalAnswered = useCallback((botId: string) => {
    const count = botsRef.current?.find((bot) => bot.id === botId)?.pendingApprovals ?? 0;
    if (count !== 1) return;
    setAnswered((current) => new Set(current).add(botId));
  }, []);
  const onRunCompleted = useCallback((botId: string, threadId: string | undefined) => {
    addCompleted([botId]);
    if (threadId) addCompletedChats([threadId]);
  }, [addCompleted, addCompletedChats]);
  const onBotCreated = useCallback((botId: string) => addHatching([botId]), [addHatching]);

  const motionFor = useCallback((bot: MotionBot, now: number) => {
    const open = openChat?.botId === bot.id ? openChat : null;
    const live: AvatarMotionState | undefined = open && (open.run || open.failure || open.waitingApproval)
      ? { run: open.run, waiting: open.waitingApproval, failure: open.failure } : undefined;
    const others = bot.activity.chats.filter((chat) => chat.threadId !== open?.threadId).map(chatMotionState);
    const state = botMotionState(live ? [live, ...others] : others);
    return avatarMotion({
      ...state,
      waiting: state.waiting || bot.pendingApprovals > 1 || (bot.pendingApprovals === 1 && !answered.has(bot.id)),
      completed: completedBotIds.has(bot.id),
      created: hatchingBotIds.has(bot.id),
      newMessage: bot.lastActivityAt !== null && wigglingBotIds.has(bot.id),
      asleep: isAsleep(bot.lastActivityAt, now),
    });
  }, [openChat, answered, completedBotIds, hatchingBotIds, wigglingBotIds]);

  const chatMotionFor = useCallback((bot: Pick<Bot, "id" | "activity">, threadId: string) => {
    const open = openChat?.botId === bot.id && openChat.threadId === threadId ? openChat : null;
    const chat = bot.activity.chats.find((entry) => entry.threadId === threadId);
    const state = open ? { run: open.run, waiting: open.waitingApproval, failure: open.failure } : chat ? chatMotionState(chat) : {};
    return avatarMotion({ ...state, completed: completedChatIds.has(threadId) });
  }, [openChat, completedChatIds]);

  return { onRunActivity, onApprovalAnswered, onRunCompleted, onBotCreated, wiggle, motionFor, chatMotionFor };
}

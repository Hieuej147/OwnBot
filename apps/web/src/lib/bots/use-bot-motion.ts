import { useCallback, useEffect, useRef, useState } from "react";
import type { Bot } from "../../api/bots";
import { ONE_SHOT_MS, avatarMotion, type AvatarMotionId } from "../avatar/avatar-motion";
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

interface OpenRun extends RunActivity {
  botId: string;
}

interface BotMotion {
  /** The open chat reports its live run state. */
  onRunActivity: (botId: string, activity: RunActivity) => void;
  /** The open chat of the bot answered the approval it waited for (or sent a message instead). */
  onApprovalAnswered: (botId: string) => void;
  /** A run of the bot completed: its avatar plays Done once. */
  onRunCompleted: (botId: string) => void;
  /** The bot was created in this tab: its avatar plays Hatch once. */
  onBotCreated: (botId: string) => void;
  /** Bots that should play New message once, because a message arrived while they were not open. */
  wigglingBotIds: ReadonlySet<string>;
  wiggle: (botIds: readonly string[]) => void;
  /** The motion of the bot's avatar now (see avatarMotion). */
  motionFor: (bot: Pick<Bot, "id" | "lastActivityAt" | "pendingApprovals" | "activity">, now: number) => AvatarMotionId;
}

/**
 * Combines the open chat's run, the polled bot activity, and one-shot motions.
 */
export function useBotMotion(bots: readonly Pick<Bot, "id" | "pendingApprovals">[] | undefined): BotMotion {
  const [openRun, setOpenRun] = useState<OpenRun | null>(null);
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
  const [hatchingBotIds, addHatching] = useTimedSet(ONE_SHOT_MS.hatch);

  const onRunActivity = useCallback((botId: string, activity: RunActivity) => {
    const idle = activity.phase === "idle" && activity.failure === null && !activity.waitingApproval;
    setOpenRun((current) => (!idle ? { botId, ...activity } : current?.botId === botId ? null : current));
  }, []);
  const onApprovalAnswered = useCallback((botId: string) => {
    const count = botsRef.current?.find((bot) => bot.id === botId)?.pendingApprovals ?? 0;
    if (count !== 1) return;
    setAnswered((current) => new Set(current).add(botId));
  }, []);
  const onRunCompleted = useCallback((botId: string) => addCompleted([botId]), [addCompleted]);
  const onBotCreated = useCallback((botId: string) => addHatching([botId]), [addHatching]);

  const motionFor = useCallback(
    (bot: Pick<Bot, "id" | "lastActivityAt" | "pendingApprovals" | "activity">, now: number) => {
      const run = openRun?.botId === bot.id ? openRun : null;
      return avatarMotion({
        phase: run?.phase ?? "idle",
        failure: run?.failure ?? null,
        ...(run ? {} : { backgroundActivity: bot.activity }),
        waitingApproval: run?.waitingApproval || bot.pendingApprovals > 1 ||
          (bot.pendingApprovals === 1 && !answered.has(bot.id)),
        justCompleted: completedBotIds.has(bot.id),
        justCreated: hatchingBotIds.has(bot.id),
        lastActivityAt: bot.lastActivityAt,
        now,
      });
    },
    [openRun, answered, completedBotIds, hatchingBotIds],
  );

  return { onRunActivity, onApprovalAnswered, onRunCompleted, onBotCreated, wigglingBotIds, wiggle, motionFor };
}

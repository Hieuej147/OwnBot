import { LIVE_DRAFT_LIMIT, type LiveDraftTarget } from "./channel-work.ts";
import type { LiveDraft } from "./live-draft.ts";
import { RUN_DONE_MS } from "./run-completion.ts";
import { runStatus } from "./run-status.ts";
import { hostRunStart } from "./run-status-clock.ts";

export interface GroupLiveReply {
  target: LiveDraftTarget;
  draft: LiveDraft;
  startedAt: number;
}

type StreamDraft = (target: LiveDraftTarget, signal: AbortSignal, publish: (draft: LiveDraft) => void) => void;
type Entry = {
  controller: AbortController;
  reply?: GroupLiveReply | undefined;
  startedAt: number;
  active: boolean;
  finished: boolean;
  timer?: ReturnType<typeof setTimeout> | undefined;
};

/** The run's start on the host once the task list knows it, else when this device first follows it. */
function targetStart(target: LiveDraftTarget, fallback: number) {
  return target.runStartedAt === undefined ? fallback : Math.min(hostRunStart(target.runStartedAt), fallback);
}

/** Shares the group's bounded set of streams between the live replies and the activity faces. */
export function createGroupLiveReplies(stream: StreamDraft) {
  const entries = new Map<string, Entry>();
  const played = new Set<string>();
  const listeners = new Set<() => void>();
  let desired = new Map<string, LiveDraftTarget>();
  let snapshot: readonly GroupLiveReply[] = [];

  function publish() {
    const next = [...entries.values()].flatMap(({ active, reply }) => reply && (active || reply.draft.finished) ? [reply] : []);
    if (next.length === snapshot.length && next.every((reply, index) => reply === snapshot[index])) return;
    snapshot = next;
    for (const listener of listeners) listener();
  }

  function remove(key: string, entry: Entry) {
    entry.controller.abort();
    clearTimeout(entry.timer);
    entries.delete(key);
  }

  function start(key: string, target: LiveDraftTarget) {
    const entry: Entry = { controller: new AbortController(), startedAt: targetStart(target, Date.now()), active: true, finished: false };
    entries.set(key, entry);
    stream(target, entry.controller.signal, (draft) => {
      if (entry.controller.signal.aborted) return;
      entry.reply = { target: desired.get(key) ?? target, draft, startedAt: entry.startedAt };
      if (draft.finished) {
        entry.finished = true;
        entry.controller.abort();
        clearTimeout(entry.timer);
        if (draft.status?.motion === "done" && !played.has(key)) {
          played.add(key);
          entry.timer = setTimeout(() => {
            if (entry.active) entry.reply = undefined;
            else remove(key, entry);
            publish();
          }, RUN_DONE_MS);
        } else {
          entry.reply = undefined;
          if (!entry.active) remove(key, entry);
        }
        fillOpenSlots();
      }
      publish();
    });
  }

  function fillOpenSlots() {
    let running = [...entries.values()].filter((entry) => !entry.finished).length;
    for (const [key, target] of desired) {
      if (running === LIVE_DRAFT_LIMIT) break;
      if (entries.has(key)) continue;
      running++;
      start(key, target);
    }
  }

  return {
    update(targets: readonly LiveDraftTarget[]) {
      desired = new Map(targets.map((target) => [target.runId, target]));
      for (const [key, entry] of entries) {
        const target = desired.get(key);
        const wasActive = entry.active;
        entry.active = !!target;
        if (target) {
          if (!wasActive && !entry.finished) clearTimeout(entry.timer);
          entry.startedAt = targetStart(target, entry.startedAt);
          if (entry.reply && (target.waitingForPerson !== entry.reply.target.waitingForPerson || entry.startedAt !== entry.reply.startedAt)) {
            entry.reply = { ...entry.reply, target, startedAt: entry.startedAt };
          }
        } else if (entry.finished) {
          if (!entry.reply) remove(key, entry);
        } else if (wasActive) {
          // The task list can stop listing the run before its stream delivers the terminal frame.
          entry.timer = setTimeout(() => {
            remove(key, entry);
            fillOpenSlots();
          }, RUN_DONE_MS);
        }
      }
      fillOpenSlots();
      publish();
    },
    reset() {
      desired.clear();
      played.clear();
      for (const [key, entry] of entries) remove(key, entry);
      publish();
    },
    getSnapshot: () => snapshot,
    subscribe(listener: () => void) {
      listeners.add(listener);
      return () => { listeners.delete(listener); };
    },
  };
}

export function groupReplyStatus({ draft, target }: GroupLiveReply) {
  if (target.waitingForPerson && !draft.finished) return runStatus({ hasParts: true, waiting: true });
  return draft.status;
}

export function groupReplyMotion(replies: readonly GroupLiveReply[], botId: string) {
  const matching = replies.filter(({ target }) => target.recipientBotId === botId);
  const reply = matching.find(({ draft, target }) => !draft.finished && !target.waitingForPerson) ?? matching[0];
  return (reply && groupReplyStatus(reply)?.motion) ?? "working";
}

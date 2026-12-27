// Thinking adapted from OpenBot chat-transcript.tsx (MIT, Copyright (c) 2026 CopilotKit).
import { useEffect, useLayoutEffect, useMemo, useState, useSyncExternalStore } from "react";
import { providerRetryLabel, subscribeProviderRetry, createRunElapsed, createRunStatusClock, runStatus, workerWaitingNotice, type RunCompletion, type RunStatus } from "@ownbot/client-core";
import type { RunActivitySource } from "@ownbot/contracts";
import { useAuiState } from "@assistant-ui/react";
import { useQuery } from "@tanstack/react-query";
import { workerStatus } from "../../api/notifications";
import { threadActivityParts } from "../../lib/chat/thread-activity";
import type { Bot } from "../../lib/bots/types";
import { Avatar } from "../bots/bot-avatar";

export default function ThreadActivity({ bot, waitingApproval, threadId, source, completed, failed, still = false }: {
  bot: Bot;
  threadId?: string | undefined;
  waitingApproval?: boolean | undefined;
  source?: RunActivitySource | undefined;
  completed?: RunCompletion | undefined;
  failed?: boolean;
  still?: boolean;
}) {
  const running = useAuiState((state) => state.thread.isRunning);
  const threadKey = useAuiState((state) => state.threadListItem.id);
  const messages = useAuiState((state) => state.thread.messages);
  const retry = useSyncExternalStore(subscribeProviderRetry, () => running ? providerRetryLabel(threadId) : undefined, () => undefined);
  const activity = useMemo(() => threadActivityParts(messages, running, waitingApproval), [messages, running, waitingApproval]);
  const [clock] = useState(createRunStatusClock);
  const { startedAt, streaming } = useSyncExternalStore(clock.subscribe, clock.getSnapshot, clock.getSnapshot);
  useLayoutEffect(() => () => clock.reset(), [clock]);
  useLayoutEffect(() => clock.update(running, threadKey, activity.text), [activity.text, clock, running, threadKey]);
  const terminal = completed?.playing || failed ? runStatus(activity, { outcome: failed ? "failed" : "completed" }) : undefined;
  if (terminal?.motion === "failed") return null;
  if (terminal) return <BotLine key={completed?.runId} bot={bot} status={terminal} />;
  if (completed || !running || startedAt === undefined) return null;
  return <Thinking bot={bot} startedAt={startedAt} activity={activity} retry={retry} streaming={streaming} source={source} still={still} />;
}

/** Watch the visible running label, including a browser group that folded the tool into its summary. */
function useToolInView(transcript: HTMLElement | null, toolCallId: string | undefined) {
  const [visibleTool, setVisibleTool] = useState<string>();
  useEffect(() => {
    if (!transcript || !toolCallId) return;
    const root = transcript;
    const id = toolCallId;
    let labels: Element[] = [];
    const visible = new Set<Element>();
    const intersection = new IntersectionObserver((entries) => {
      for (const entry of entries) {
        if (!labels.includes(entry.target)) continue;
        if (entry.isIntersecting) visible.add(entry.target);
        else visible.delete(entry.target);
      }
      setVisibleTool(visible.size ? toolCallId : undefined);
    });
    function watchLabels() {
      const next = [...root.querySelectorAll("[data-running-tool-ids]")]
        .filter((label) => label.getAttribute("data-running-tool-ids")?.split(" ").includes(id));
      for (const label of labels) {
        if (next.includes(label)) continue;
        intersection.unobserve(label);
        visible.delete(label);
      }
      const previous = labels;
      labels = next;
      for (const label of next) if (!previous.includes(label)) intersection.observe(label);
      if (!visible.size) setVisibleTool(undefined);
    }
    watchLabels();
    const changes = new MutationObserver(watchLabels);
    changes.observe(transcript, { subtree: true, childList: true, attributes: true, attributeFilter: ["data-running-tool-ids"] });
    return () => {
      intersection.disconnect();
      changes.disconnect();
    };
  }, [transcript, toolCallId]);
  return !!toolCallId && visibleTool === toolCallId;
}

function BotLine({ bot, status, startedAt, still = false }: {
  bot: Bot; status: RunStatus | undefined; startedAt?: number; still?: boolean;
}) {
  const label = status?.label;
  return <div data-run-status={status ? "" : undefined}
    className={status ? "my-3 flex items-center gap-2 text-sm text-muted-foreground" : "sr-only"}>
    {status && <Avatar bot={bot} size="sm" className="size-6 shrink-0" motion={status.motion} still={still} aria-hidden="true" />}
    <span role="status" aria-live="polite"
      className={!label ? "sr-only" : status?.motion === "thinking" ? "tool-line-running" : undefined}>{label}</span>
    {status && startedAt !== undefined && <RunElapsed startedAt={startedAt} withLabel={label !== undefined} />}
  </div>;
}

function Thinking({ bot, activity, startedAt, retry, streaming, source, still }: {
  bot: Bot; activity: ReturnType<typeof threadActivityParts>; startedAt: number; retry: string | undefined; streaming: boolean;
  source: RunActivitySource | undefined;
  still: boolean;
}) {
  const worker = useQuery({
    queryKey: ["worker-status"], queryFn: workerStatus, refetchInterval: 5_000, retry: false,
    enabled: !activity.hasParts && !activity.waiting && !retry,
  });
  const [anchor, setAnchor] = useState<HTMLDivElement | null>(null);
  const toolInView = useToolInView(anchor?.parentElement ?? null, activity.active?.toolCallId);
  const status = activity.status({ streaming, retry, workerNotice: workerWaitingNotice(worker.data), toolInView, source });
  return <div ref={setAnchor}>
    <BotLine bot={bot} status={status} startedAt={startedAt} still={still} />
  </div>;
}

export function RunElapsed({ startedAt, withLabel }: { startedAt: number; withLabel: boolean }) {
  const elapsed = useMemo(() => createRunElapsed(startedAt), [startedAt]);
  const time = useSyncExternalStore(elapsed.subscribe, elapsed.getSnapshot, elapsed.getSnapshot);
  return <span data-run-elapsed="" aria-hidden="true" className="shrink-0 tabular-nums">{withLabel && "· "}{time}</span>;
}

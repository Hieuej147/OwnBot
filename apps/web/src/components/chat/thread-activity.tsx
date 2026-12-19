import { useSyncExternalStore } from "react";
import { providerRetryLabel, subscribeProviderRetry } from "@ownbot/client-core";
import { useAuiState } from "@assistant-ui/react";
import { useQuery } from "@tanstack/react-query";
import { workerStatus } from "../../api/notifications";
import { STEP_LABEL_TOOLS, stepLabel, storedCallTarget } from "@ownbot/contracts";
import type { BotRecord } from "../../api/bots";
import type { AvatarMotionId } from "../../lib/avatar/avatar-motion";
import { Avatar } from "../bots/bot-avatar";
import { composioToolLabel, mcpToolLabel } from "../../lib/chat/tool-card";
import { threadActivityParts } from "../../lib/chat/thread-activity";
import { useHasActiveTurnSteps } from "./tool-card";

const TOOL_LABELS: Record<string, string> = {
  get_current_time: "Checking the time…", rename_thread: "Renaming chat…",
  schedule_create: "Creating a routine…", schedule_list: "Listing routines…", schedule_cancel: "Removing a routine…",
};
const VERBS: Record<string, string> = { list: "Listing", get: "Fetching", search: "Searching", create: "Creating", update: "Updating", delete: "Deleting", send: "Sending", read: "Reading", fetch: "Fetching", check: "Checking" };

/** Live activity below the current run until its steps row takes over. */
export default function ThreadActivity({ bot, motion, waitingApproval, threadId }: {
  bot: Pick<BotRecord, "id" | "avatar" | "color">;
  threadId?: string | undefined;
  motion?: AvatarMotionId | undefined;
  waitingApproval?: boolean | undefined;
}) {
  const running = useAuiState((state) => state.thread.isRunning);
  const messages = useAuiState((state) => state.thread.messages);
  const hasActiveSteps = useHasActiveTurnSteps();
  const retry = useSyncExternalStore(subscribeProviderRetry, () => running ? providerRetryLabel(threadId) : undefined, () => undefined);
  if (hasActiveSteps && !retry) return null;
  const activity = threadActivityParts(messages, running, waitingApproval);
  const { hasParts, active, writing, waiting } = activity;
  const last = messages.at(-1);
  if (!waiting && (!running || (!retry && last?.role === "assistant" && last.status.type === "requires-action"))) return null;
  const avatarMotion = waiting ? "waiting" : motion ?? activity.motion;
  if (!hasParts && !waiting && !retry) return <Waiting bot={bot} motion={avatarMotion} />;
  let label = retry ?? (waiting ? "Waiting for you…" : writing ? "Writing…" : "Thinking…");
  if (!retry && !waiting && active) {
    const target = storedCallTarget({ name: active.toolName, arguments: active.argsText });
    const mcp = mcpToolLabel(target.name);
    const composio = composioToolLabel(target.name, { result: active.result });
    const [verb, ...words] = target.name.split("_");
    const fallback = VERBS[verb!] && words.length ? `${VERBS[verb!]} ${words.join(" ")}…` : `Running ${target.name.replaceAll("_", " ")}…`;
    label = STEP_LABEL_TOOLS.has(target.name) ? stepLabel(target.name, target.name === active.toolName ? active.args : active.args.arguments)
      : TOOL_LABELS[target.name] ?? (composio ? `${composio.toolkit} · ${composio.tool}` : mcp ? `${mcp.server} · ${mcp.tool}` : fallback);
  }
  return <div role="status" aria-live="polite" aria-atomic="true" className="my-3 flex min-w-0 items-center gap-2 text-sm text-muted-foreground">
    {!hasActiveSteps && <Avatar bot={bot} size="sm" className="size-6" motion={avatarMotion} />}
    <span className="min-w-0 break-words font-medium">{label}</span>
  </div>;
}

/**
 * Before the run's first output: a run is queued until a worker claims it, so with no worker online
 * (GET /api/worker-status) say so instead of looking like the model is thinking.
 */
function Waiting({ bot, motion }: { bot: Pick<BotRecord, "id" | "avatar" | "color">; motion: AvatarMotionId }) {
  const status = useQuery({ queryKey: ["worker-status"], queryFn: workerStatus, refetchInterval: 5_000, retry: false });
  const offline = status.data?.ready === false;
  const draining = status.data?.queued ? status.data.draining : undefined;
  const drainNotice = draining === "update" ? "OwnBot is about to update. Your message runs right after."
    : draining === "backup" ? "OwnBot is making a backup. Your message runs right after." : undefined;
  return <div role="status" aria-live="polite" aria-atomic="true" className="my-3 flex min-w-0 items-center gap-2 text-sm text-muted-foreground">
    <Avatar bot={bot} size="sm" className="size-6" motion={motion} waiting={Boolean(drainNotice) || offline || motion === "waiting"} />
    <span className="min-w-0 break-words font-medium">{drainNotice ?? (offline ? "Waiting for a worker… Your message runs as soon as one is online." : "Thinking…")}</span>
  </div>;
}

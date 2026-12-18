import { useState } from "react";
import { Link } from "react-router-dom";
import { IconChevronLeft, IconMenu2, IconSettings, IconX } from "@tabler/icons-react";
import type { ChannelMessage } from "@ownbot/contracts";
import { chatPath } from "../../app/routes";
import type { Bot } from "../../lib/bots/types";
import { isNotFound } from "../../lib/api-errors";
import { channelErrorText } from "../../lib/channels/channel-errors";
import { awaitingReplies, liveDraftTargets, stopTargets, workingBots } from "@ownbot/client-core";
import { useChannel, useChannelHistory, useChannelTasks, useChannelWaiting, useReadOpenChannel, useStopTask, useStoppedTasks, useUpdateChannel } from "../../lib/channels/queries";
import { cn } from "../../lib/utils";
import { Avatar } from "../bots/bot-avatar";
import { Button } from "../ui/button";
import { IconButton } from "../ui/icon-button";
import { Sheet, SheetContent } from "../ui/sheet";
import { Skeleton } from "../ui/skeleton";
import ChannelComposer from "./channel-composer";
import ChannelHistory from "./channel-history";
import ChannelMembers from "./channel-members";
import ChannelSettings from "./channel-settings";
import { ChannelActivity, ChannelApprovals, ChannelAwaiting, ChannelLiveReplies, ChannelStopped } from "./channel-work";

type Pane = "members" | "settings";

/**
 * A group view with member avatars and settings in the header, one history, and one composer.
 * Everything comes from the channel API and its change stream: a bot's run happens in its
 * own execution chat, which each task links to; its answer arrives in this history. While members
 * work, one line under the history says who; above the composer are the answers a member waits
 * for and the work that stopped (Continue, Reassign, Cancel); Stop in the composer ends it all.
 */
export default function ChannelView({ channelId, bots, now, backHref, onOpenSidebar }: {
  channelId: string;
  /** The person's bots (not archived); undefined while loading. */
  bots: readonly Bot[] | undefined;
  now: number;
  backHref: string;
  onOpenSidebar: (() => void) | undefined;
}) {
  const channel = useChannel(channelId);
  const history = useChannelHistory(channelId);
  useReadOpenChannel(channelId, channel.data && !channel.isError ? history.messages.at(-1)?.seq : undefined);
  const tasks = useChannelTasks(channelId);
  const stop = useStopTask(channelId);
  const stopped = useStoppedTasks(channelId, tasks.follow);
  const waiting = useChannelWaiting(channelId, tasks.tasks.filter((task) => task.waitingForPerson).map((task) => task.id).join());
  const restore = useUpdateChannel(channelId);
  const [pane, setPane] = useState<Pane | null>(null);
  const [replyTo, setReplyTo] = useState<ChannelMessage | null>(null);
  const [stopping, setStopping] = useState<ReadonlySet<string>>(new Set());
  const botsById = new Map((bots ?? []).map((bot) => [bot.id, bot]));

  if (channel.isError) {
    const missing = isNotFound(channel.error);
    return (
      <div className="flex flex-1 flex-col items-center justify-center gap-3 p-4 text-center">
        <p role="alert" className="text-sm font-medium">{missing ? "This group does not exist." : "Could not load this group."}</p>
        {missing ? <Button variant="outline" size="sm" render={<Link to={backHref} />}>All groups</Button>
          : <Button variant="outline" size="sm" onClick={() => void channel.refetch()}>Try again</Button>}
      </div>
    );
  }

  const record = channel.data;
  const members = record?.members ?? [];
  const workers = members.filter((member) => botsById.has(member.botId));
  const recipientName = (botId: string) => members.find((member) => member.botId === botId)?.name ?? botsById.get(botId)?.name ?? "A former member";
  const stopTask = (taskId: string) => {
    setStopping((current) => new Set([...current, taskId]));
    stop.mutate(taskId, { onSettled: () => setStopping((current) => new Set([...current].filter((id) => id !== taskId))) });
  };
  const stopAll = () => { for (const taskId of stopTargets(tasks.tasks)) if (!stopping.has(taskId)) stopTask(taskId); };
  const archived = record?.archivedAt != null;
  const working = workingBots(tasks.tasks);
  const awaiting = awaitingReplies(tasks.tasks);
  const running = stopTargets(tasks.tasks).length > 0;
  const workerMembers = workers.map(({ botId, name }) => ({ botId, name }));
  const workError = stopped.resume.error ?? stopped.cancel.error ?? (stop.isError ? stop.error : null);

  return (
    <div className="flex min-h-0 flex-1 flex-col">
      <header className="flex h-14 shrink-0 items-center gap-1 px-3">
        {onOpenSidebar ? <IconButton label="Open sidebar" icon={<IconMenu2 />} onClick={onOpenSidebar} /> : null}
        <IconButton label="All groups" icon={<IconChevronLeft />} render={<Link to={backHref} />} />
        <div className="min-w-0 flex-1">
          <h1 className="truncate text-base font-semibold">{record?.name ?? <Skeleton className="h-5 w-32" />}</h1>
          {record?.leadBotId ? <p className="truncate text-xs text-muted-foreground">Lead: {recipientName(record.leadBotId)}</p> : null}
        </div>
        <button type="button" aria-label={`Members (${members.length})`} disabled={!record} onClick={() => setPane("members")}
          className="flex items-center -space-x-3 rounded-full p-0.5 hover:bg-foreground/5">
          {members.slice(0, 4).map((member) => {
            const bot = botsById.get(member.botId);
            return bot ? <Avatar key={member.botId} bot={bot} size="sm" className="rounded-full ring-2 ring-background" /> : null;
          })}
          {members.length === 0 ? <span className="px-2 text-sm">Members</span> : null}
        </button>
        <IconButton label="Group settings" icon={<IconSettings />} disabled={!record} onClick={() => setPane("settings")} />
      </header>

      {archived ? (
        <div role="status" className="mx-auto flex w-full max-w-3xl items-center gap-2 px-4 pb-2 text-sm">
          <span className="flex-1 text-muted-foreground">This group is archived. Its history is kept.</span>
          <Button size="sm" variant="outline" disabled={restore.isPending} onClick={() => restore.mutate({ archived: false })}>Restore</Button>
          {restore.isError ? <span role="alert" className="text-xs font-medium">{channelErrorText(restore.error)}</span> : null}
        </div>
      ) : null}

      <div className="flex min-h-0 flex-1 flex-col-reverse overflow-y-auto">
        <div className="mx-auto flex w-full max-w-3xl flex-col gap-4 px-4 py-4">
          {history.isPending ? (
            <div role="status" aria-label="Loading history" className="flex flex-col gap-3">{Array.from({ length: 3 }, (_, index) => <Skeleton key={index} className="h-12 w-full" />)}</div>
          ) : history.isError && history.messages.length === 0 ? (
            <div className="flex flex-col items-start gap-2">
              <p role="alert" className="text-sm font-medium">Could not load the history.</p>
              <Button variant="outline" size="sm" onClick={() => void history.refetch()}>Try again</Button>
            </div>
          ) : history.messages.length === 0 ? (
            <div className="flex flex-col items-center gap-2 py-12 text-center">
              <h2 className="text-lg font-semibold">{record?.name}</h2>
              <p className="max-w-sm text-sm text-pretty text-muted-foreground">
                {members.length === 0 ? "Add bots, then ask them with @." : "Ask a bot with @, several with @A @B, or everyone with @everyone."}
              </p>
              {members.length === 0 && record ? <Button size="sm" variant="outline" onClick={() => setPane("members")}>Add bots</Button> : null}
            </div>
          ) : (
            <ChannelHistory messages={history.messages} followed={tasks.tasks} botsById={botsById} hasMembers={workers.length > 0} now={now}
              onReply={setReplyTo} onStop={stopTask} stopping={stopping}
              older={{ has: history.hasNextPage, loading: history.isFetchingNextPage, failed: history.isFetchNextPageError, load: () => void history.fetchNextPage({ cancelRefetch: false }) }} />
          )}
          <ChannelLiveReplies targets={liveDraftTargets(tasks.tasks)} botsById={botsById} name={recipientName} />
          <ChannelActivity botIds={working} botsById={botsById} name={recipientName} />
        </div>
      </div>

      <div className="mx-auto flex w-full max-w-3xl shrink-0 flex-col gap-2 px-4 pb-4">
        {tasks.openError ? (
          <p role="alert" className="flex items-center gap-2 text-sm font-medium">
            Could not load the group's work in progress.
            <Button size="xs" variant="outline" onClick={tasks.retryOpen}>Try again</Button>
          </p>
        ) : null}
        <ChannelApprovals items={waiting.items} name={recipientName} busy={waiting.answer.isPending} workHref={chatPath}
          error={waiting.answer.isError ? "Your answer was not sent. Try again." : null}
          onQuestionAnswer={(item, questionAnswer) => waiting.answer.mutate({ item, questionAnswer })}
          onAnswer={(item, approved, always) => waiting.answer.mutate({ item, approved, ...(always ? { always } : {}) })} />
        {awaiting.map((group) => <ChannelAwaiting key={group.parentTaskId} group={group} name={recipientName} onStop={stopTask} stopping={stopping} />)}
        {archived ? null : (
          <ChannelStopped tasks={stopped.tasks} members={workerMembers} name={recipientName} busy={stopped.resume.isPending || stopped.cancel.isPending}
            onResume={(taskId, recipientBotId) => stopped.resume.mutate({ taskId, recipientBotId })} onCancel={(taskId) => stopped.cancel.mutate(taskId)} />
        )}
        {workError ? <p role="alert" className="text-sm font-medium">{channelErrorText(workError)}</p> : null}
        {record ? (
          <ChannelComposer channelId={channelId} members={workerMembers} botsById={botsById} disabled={archived}
            onStop={running ? stopAll : undefined}
            replyTo={replyTo} onReplyDone={(id) => setReplyTo((current) => (current?.id === id ? null : current))} onSent={tasks.follow} />
        ) : null}
      </div>

      <Sheet open={pane !== null} onOpenChange={(open) => { if (!open) setPane(null); }}>
        <SheetContent side="right" title={pane === "settings" ? "Group settings" : "Members"}>
          <div className="flex items-center gap-1 px-4 pt-4">
            {(["members", "settings"] as const).map((value) => (
              <Button key={value} size="sm" variant={pane === value ? "secondary" : "ghost"} aria-pressed={pane === value} onClick={() => setPane(value)}>
                {value === "members" ? `Members (${members.length})` : "Settings"}
              </Button>
            ))}
            <span className="flex-1" />
            <IconButton label="Close" icon={<IconX />} onClick={() => setPane(null)} />
          </div>
          <div className={cn("min-h-0 flex-1 overflow-y-auto p-4")}>
            {record && pane === "members" ? <ChannelMembers channel={record} bots={bots} /> : null}
            {record && pane === "settings" ? <ChannelSettings channel={record} /> : null}
          </div>
        </SheetContent>
      </Sheet>
    </div>
  );
}

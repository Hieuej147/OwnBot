import { FullApprovalArguments } from "../approvals/approval-details";
import { useState } from "react";
import { Link } from "react-router-dom";
import { IconChevronDown, IconPlayerStop } from "@tabler/icons-react";
import { CHANNEL_ASSIGNMENT_LIMIT, plainMentionText, storedCallTarget, type AnswerQuestionBody, type ChannelTask, type ChannelWaitingItem } from "@ownbot/contracts";
import type { Bot } from "../../lib/bots/types";
import { groupReplyMotion, groupReplyStatus, pausedGroups, taskStatusText, workingSentence, type AwaitingGroup, type AwaitingState, type GroupLiveReply, type LiveDraftTarget } from "@ownbot/client-core";
import { useGroupLiveReplies } from "../../lib/channels/live-draft";
import { BotMessageText } from "./channel-history";
import { PlanCard } from "../chat/plan-card";
import { RunElapsed } from "../chat/thread-activity";
import { cn } from "../../lib/utils";
import { QuestionCard } from "../approvals/question-card";
import { ConfirmCard } from "../approvals/confirm-card";
import { SkillPackageDetails } from "../skills/skill-package-details";
import { Avatar } from "../bots/bot-avatar";
import { Button } from "../ui/button";
import { DropdownMenu, DropdownMenuContent, DropdownMenuItem, DropdownMenuTrigger } from "../ui/dropdown-menu";

/*
 * Show active members under the history. Above the composer, show the replies members are
 * waiting for and any stopped work.
 */

function LiveReply({ reply, bot, name }: { reply: GroupLiveReply; bot: Bot | undefined; name: string }) {
  const { target, draft, startedAt } = reply;
  const status = groupReplyStatus(reply);
  if (!draft.visible || !status) return null;
  return (
    <li data-live-reply={target.id} aria-busy={!draft.finished} className="flex gap-3">
      {bot ? <Avatar bot={bot} size="sm" motion={status.motion} aria-hidden="true" /> : null}
      <div className="flex min-w-0 flex-1 flex-col gap-0.5">
        <p className="flex items-baseline gap-2 text-sm text-muted-foreground">
          <span className="font-medium text-foreground">{name}</span>
          <span className="text-xs" data-live-step>{status.label}</span>
          {!draft.finished && <RunElapsed startedAt={startedAt} withLabel />}
        </p>
        {!draft.finished && draft.plan ? <PlanCard plan={draft.plan} running /> : null}
        {!draft.finished && draft.text ? <BotMessageText text={draft.text} streaming /> : null}
      </div>
    </li>
  );
}

/** Under the history: the replies members are writing now, streamed from their runs. */
export function ChannelLiveWork({ targets, botIds, botsById, name }: {
  targets: readonly LiveDraftTarget[]; botIds: readonly string[]; botsById: ReadonlyMap<string, Bot>; name: (botId: string) => string;
}) {
  const replies = useGroupLiveReplies(targets);
  const visible = replies.filter(({ draft }) => draft.visible);
  return <>
    {visible.length > 0 && <ol aria-label="Replies being written" className="flex flex-col gap-4">
      {visible.map((reply) => <LiveReply key={reply.target.runId} reply={reply} bot={botsById.get(reply.target.recipientBotId)} name={name(reply.target.recipientBotId)} />)}
    </ol>}
    <ChannelActivity botIds={botIds} botsById={botsById} name={name} replies={replies} />
  </>;
}

/** One line under the history while members work:their faces and "Writer and Editor are working". */
function ChannelActivity({ botIds, botsById, name, replies }: {
  botIds: readonly string[]; botsById: ReadonlyMap<string, Bot>; name: (botId: string) => string; replies: readonly GroupLiveReply[];
}) {
  if (botIds.length === 0) return null;
  return (
    <div role="status" aria-live="polite" data-channel-activity className="flex items-center gap-3 text-sm text-muted-foreground">
      <span className="flex shrink-0 -space-x-3">
        {botIds.map((botId) => {
          const bot = botsById.get(botId);
          return bot ? <Avatar key={botId} bot={bot} size="sm" motion={groupReplyMotion(replies, botId)} aria-hidden="true" className="rounded-full ring-2 ring-background" /> : null;
        })}
      </span>
      <span className="motion-safe:animate-pulse">{workingSentence(botIds.map(name))}</span>
    </div>
  );
}

const STATE_TEXT: Record<AwaitingState, string> = { asked: "Asked", working: "Working", replied: "Replied", failed: "Failed" };

/**
 * Above the composer while a member waits for the parts it gave others: one row for each member it
 * asked, with the state of the answer and Stop while it is asked or working. It folds to its title.
 */
export function ChannelAwaiting({ group, name, onStop, stopping }: {
  group: AwaitingGroup;
  name: (botId: string) => string;
  onStop: (taskId: string) => void;
  stopping: ReadonlySet<string>;
}) {
  const [open, setOpen] = useState(true);
  const done = group.rows.filter((row) => row.state === "replied").length;
  const asker = group.askerBotId ? name(group.askerBotId) : "A member";
  return (
    <section aria-label={`${asker} waits for replies`} className="rounded-xl border border-border px-3 py-2 text-sm">
      <button type="button" aria-expanded={open} onClick={() => setOpen((value) => !value)} className="flex w-full items-center gap-2 text-left">
        <span className="min-w-0 flex-1 truncate font-medium">{asker} waits for replies</span>
        <span className="shrink-0 text-xs text-muted-foreground">{done} of {group.rows.length}</span>
        <IconChevronDown className={cn("size-4 shrink-0 transition-transform", open && "rotate-180")} />
      </button>
      {open ? (
        <ul className="mt-1 flex flex-col gap-1">
          {group.rows.map((row) => (
            <li key={row.taskId} data-awaiting-state={row.state} className="flex min-w-0 items-center gap-2">
              <span className="shrink-0 font-medium">{name(row.botId)}</span>
              {row.reply ? <span className="shrink-0 rounded bg-muted px-1 text-xs text-muted-foreground">reply</span> : null}
              <span className="min-w-0 flex-1 truncate text-muted-foreground">{plainMentionText(row.request)}</span>
              <span className={cn("shrink-0 text-xs", row.waitingForPerson && "text-primary")}>{row.waitingForPerson ? "Waiting for you" : STATE_TEXT[row.state]}</span>
              {row.state === "asked" || row.state === "working" ? (
                <Button size="icon-xs" variant="ghost" aria-label={`Stop ${name(row.botId)}`} disabled={stopping.has(row.taskId)} onClick={() => onStop(row.taskId)}><IconPlayerStop /></Button>
              ) : null}
            </li>
          ))}
        </ul>
      ) : null}
    </section>
  );
}

/**
 * One card for each piece of work that stopped (a person stopped it, or its run failed): who had it,
 * what was asked and why it stopped. Continue runs it again with the same bot, while that bot is
 * still a member; Reassign gives it to another member; Cancel drops it.
 */
export function ChannelStopped({ tasks, members, name, onResume, onCancel, busy }: {
  tasks: readonly ChannelTask[];
  /** Members that can take work. */
  members: readonly { botId: string; name: string }[];
  name: (botId: string) => string;
  onResume: (taskId: string, recipientBotId: string | null) => void;
  onCancel: (taskId: string) => void;
  busy: boolean;
}) {
  if (tasks.length === 0) return null;
  const paused = pausedGroups(tasks);
  return (
    <div className="flex flex-col gap-2">
      {paused.map(({ top, botIds }) => {
        const others = members.filter((member) => member.botId !== top.recipientBotId);
        return (
          <section key={top.id} aria-label="Paused work" data-paused-task={top.id}
            className="flex flex-wrap items-center gap-x-3 gap-y-1 rounded-xl border border-border px-3 py-2 text-sm">
            <div className="flex min-w-0 flex-1 basis-64 flex-col">
              <p className="truncate"><span className="font-medium">Paused</span> <span className="text-muted-foreground">{plainMentionText(top.request.text)}</span></p>
              <p className="text-xs text-muted-foreground">This request reached {CHANNEL_ASSIGNMENT_LIMIT} assignments. Paused: {botIds.map(name).join(", ")}.</p>
            </div>
            <div className="flex shrink-0 items-center gap-1">
              {members.some((member) => member.botId === top.recipientBotId) ? (
                <Button size="xs" disabled={busy} onClick={() => onResume(top.id, null)}>Continue</Button>
              ) : null}
              {others.length > 0 ? (
                <DropdownMenu>
                  <DropdownMenuTrigger render={<Button size="xs" variant="ghost" disabled={busy} aria-label="Reassign paused work" />}>Reassign</DropdownMenuTrigger>
                  <DropdownMenuContent side="top" align="start">
                    {others.map((member) => (
                      <DropdownMenuItem key={member.botId} onClick={() => onResume(top.id, member.botId)}>{member.name}</DropdownMenuItem>
                    ))}
                  </DropdownMenuContent>
                </DropdownMenu>
              ) : null}
              <Button size="xs" variant="ghost" disabled={busy} onClick={() => onCancel(top.id)}>Cancel</Button>
            </div>
          </section>
        );
      })}
      {tasks.filter((task) => task.status !== "paused").map((task) => {
        const owner = name(task.recipientBotId);
        // One message asks each bot once: a bot it already asked answers there, so it is not offered.
        const asked = new Set([task.recipientBotId, ...task.request.tasks.map((entry) => entry.recipientBotId)]);
        const others = members.filter((member) => !asked.has(member.botId));
        return (
          <section key={task.id} aria-label={`${owner}'s stopped work`} data-stopped-task={task.id}
            className="flex flex-wrap items-center gap-x-3 gap-y-1 rounded-xl border border-border px-3 py-2 text-sm">
            <div className="flex min-w-0 flex-1 basis-64 flex-col">
              <p className="truncate"><span className="font-medium">{owner}</span> <span className="text-muted-foreground">{plainMentionText(task.request.text)}</span></p>
              <p className="text-xs text-muted-foreground">{taskStatusText(task)}</p>
            </div>
            <div className="flex shrink-0 items-center gap-1">
              {members.some((member) => member.botId === task.recipientBotId) ? (
                <Button size="xs" disabled={busy} onClick={() => onResume(task.id, null)}>Continue</Button>
              ) : null}
              {others.length > 0 ? (
                <DropdownMenu>
                  <DropdownMenuTrigger render={<Button size="xs" variant="ghost" disabled={busy} aria-label={`Reassign ${owner}'s work`} />}>Reassign</DropdownMenuTrigger>
                  <DropdownMenuContent side="top" align="start">
                    {others.map((member) => (
                      <DropdownMenuItem key={member.botId} onClick={() => onResume(task.id, member.botId)}>{member.name}</DropdownMenuItem>
                    ))}
                  </DropdownMenuContent>
                </DropdownMenu>
              ) : null}
              <Button size="xs" variant="ghost" disabled={busy} onClick={() => onCancel(task.id)}>Cancel</Button>
            </div>
          </section>
        );
      })}
    </div>
  );
}

/** The host of a fetch_url call, for "Always allow <host>". */
function fetchHost(args: string | null): string | undefined {
  try {
    const url = (JSON.parse(args ?? "") as { url?: unknown }).url;
    return typeof url === "string" ? new URL(url).host || undefined : undefined;
  } catch {
    return undefined;
  }
}

/**
 * Above the composer, what a member's run waits for from the person, answered in the group as in a
 * chat with one bot: the call and its arguments
 * with Approve, Always allow and Reject, or a hand-off with "I did it myself". A run that waits for
 * several answers at once is answered in the member's work chat, where they are given together.
 */
export function ChannelApprovals({ items, name, onAnswer, onQuestionAnswer, busy, error, workHref }: {
  items: readonly ChannelWaitingItem[];
  name: (botId: string) => string;
  onAnswer: (item: ChannelWaitingItem, approved: boolean, always?: string) => void;
  onQuestionAnswer: (item: ChannelWaitingItem, body: AnswerQuestionBody) => void;
  busy: boolean;
  error: string | null;
  workHref: (threadId: string) => string;
}) {
  if (items.length === 0) return null;
  return (
    <div className="flex flex-col gap-2">
      {items.map((item) => {
        const bot = name(item.botId);
        if (item.kind === "question" && item.confirmBlock) {
          return <ConfirmCard key={item.interruptId} block={item.confirmBlock} busy={busy}
            onAnswer={(body) => onQuestionAnswer(item, body)} />;
        }
        if (item.kind === "question" && item.question) {
          return <QuestionCard key={item.interruptId} botName={bot} questions={item.question} busy={busy}
            onAnswer={(body) => onQuestionAnswer(item, body)} />;
        }
        const handOff = item.kind === "hand_off";
        const tool = storedCallTarget({ name: item.toolName, arguments: item.arguments ?? "" }).name;
        const host = tool === "fetch_url" ? fetchHost(item.arguments) : undefined;
        const always = !handOff && tool !== "web_search" && (tool !== "fetch_url" || host !== undefined) ? tool : undefined;
        return (
          <section key={item.interruptId} aria-label={`${bot} waits for your answer`} data-approval={item.interruptId}
            className="flex flex-col gap-2 rounded-xl border border-primary/40 px-3 py-2 text-sm">
            <p><span className="font-medium">{bot}</span> {handOff ? item.message : <>wants to run <code className="rounded bg-muted px-1">{item.toolName}</code></>}</p>
            {item.skillPreview && <SkillPackageDetails {...item.skillPreview} />}
            {item.arguments && (item.arguments.length > 2_000 ? <FullApprovalArguments text={item.arguments} />
              : <pre className="max-h-32 overflow-auto rounded-md bg-muted px-2 py-1 text-xs whitespace-pre-wrap break-all">{item.arguments}</pre>)}
            {item.answerTogether ? (
              <p className="text-xs text-muted-foreground">
                {bot} waits for several answers at once. <Link className="font-medium underline" to={workHref(item.threadId)}>Answer them in {bot}'s work</Link>.
              </p>
            ) : (
              <div className="flex flex-wrap gap-2">
                <Button size="sm" disabled={busy} onClick={() => onAnswer(item, true)}>{handOff ? "I did it myself" : "Approve"}</Button>
                {always ? <Button size="sm" variant="outline" disabled={busy} onClick={() => onAnswer(item, true, always)}>{host ? `Always allow ${host}` : "Always allow"}</Button> : null}
                <Button size="sm" variant="outline" disabled={busy} onClick={() => onAnswer(item, false)}>{handOff ? "Don't do it" : "Reject"}</Button>
              </div>
            )}
          </section>
        );
      })}
      {error ? <p role="alert" className="text-xs font-medium">{error}</p> : null}
    </div>
  );
}

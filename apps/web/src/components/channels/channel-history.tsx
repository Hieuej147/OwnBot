import { TextMessagePartProvider } from "@assistant-ui/react";
import { IconArrowBackUp, IconPlayerStop } from "@tabler/icons-react";
import { plainMentionText, type ChannelMessage, type ChannelMessageTask, type ChannelTask } from "@ownbot/contracts";
import type { Bot } from "../../lib/bots/types";
import { isOpenTask, routingText, taskStatusText } from "@ownbot/client-core";
import { mentionParts } from "@ownbot/client-core";
import { formatRelativeTime } from "../../lib/time/relative-time";
import { cn } from "../../lib/utils";
import { Avatar } from "../bots/bot-avatar";
import MarkdownText from "../chat/markdown-text";
import { Button } from "../ui/button";
import { Initial } from "../ui/settings-rows";

const authorName = (message: ChannelMessage) => (message.author.kind === "bot" ? message.author.name : message.author.name ?? "You");

/** A message's text with each picked mention as a name chip. */
function MessageText({ text }: { text: string }) {
  return (
    <p data-message-text className="text-sm break-words whitespace-pre-wrap">
      {mentionParts(text).map((part, index) => part.kind === "text"
        ? <span key={index}>{part.text}</span>
        : <span key={index} data-mention={part.botId} className="rounded bg-primary/10 px-1 font-medium text-primary">@{part.name}</span>)}
    </p>
  );
}

/**
 * Bot replies use the chat Markdown renderer and display mentions as @Name. Model-supplied
 * images render as links.
 */
export function BotMessageText({ text, streaming = false }: { text: string; streaming?: boolean }) {
  return (
    <div data-message-text className="text-sm break-words">
      <TextMessagePartProvider text={plainMentionText(text)} isRunning={streaming}>
        <MarkdownText smooth={false} images="link" interactiveTables />
      </TextMessagePartProvider>
    </div>
  );
}

/**
 * History follows message sequence and displays the recorded author. Replies quote their target.
 * Requests display the status of each assigned bot and offer Stop for running work. The lead's choice
 * shows as a quiet activity row. Each message can be replied to.
 */
export default function ChannelHistory({ messages, followed, botsById, hasMembers, now, older, onReply, onStop, stopping }: {
  messages: readonly ChannelMessage[];
  /** Tasks this page reads more often than the history (they carry "waiting for you"). */
  followed: readonly ChannelTask[];
  botsById: ReadonlyMap<string, Bot>;
  hasMembers: boolean;
  now: number;
  older: { has: boolean; loading: boolean; failed: boolean; load: () => void };
  onReply: (message: ChannelMessage) => void;
  onStop: (taskId: string) => void;
  stopping: ReadonlySet<string>;
}) {
  const byId = new Map(messages.map((message) => [message.id, message]));
  const live = new Map(followed.map((task) => [task.id, task]));
  const botName = (botId: string) => botsById.get(botId)?.name ?? "A former member";
  const taskLine = (task: ChannelMessageTask) => {
    const latest = live.get(task.id);
    const shown = latest ?? task;
    return { ...shown, waitingForPerson: latest?.waitingForPerson ?? false };
  };

  return (
    <ol aria-label="Group history" className="flex flex-col gap-4">
      {older.has || older.failed ? (
        <li className="flex flex-col items-center gap-1">
          {older.failed ? <p role="alert" className="text-xs font-medium">Could not load older messages.</p> : null}
          <Button variant="ghost" size="sm" disabled={older.loading} onClick={older.load}>{older.loading ? "Loading…" : "Load older messages"}</Button>
        </li>
      ) : null}
      {messages.map((message) => {
        if (message.kind === "context_reset") {
          return (
            <li key={message.id} data-seq={message.seq} data-kind="context_reset" role="separator" aria-label="Context reset"
              className="flex items-center gap-3 text-xs text-muted-foreground">
              <span className="h-px flex-1 bg-border" />
              <span>Context reset. Members read only what comes after.</span>
              <span className="h-px flex-1 bg-border" />
            </li>
          );
        }
        if (message.kind === "activity") {
          return (
            <li key={message.id} data-seq={message.seq} data-kind="activity" className="text-center text-xs text-muted-foreground">
              {authorName(message)}: {plainMentionText(message.text)}
            </li>
          );
        }
        const bot = message.author.kind === "bot" ? botsById.get(message.author.botId) : undefined;
        const name = authorName(message);
        const replied = message.replyToMessageId ? byId.get(message.replyToMessageId) : undefined;
        const routing = routingText(message.routing, hasMembers);
        return (
          <li key={message.id} data-seq={message.seq} data-author={message.author.kind} className="group/message flex gap-3">
            {bot ? <Avatar bot={bot} size="sm" /> : <Initial text={name} />}
            <div className="flex min-w-0 flex-1 flex-col gap-0.5">
              <p className="flex items-baseline gap-2 text-sm">
                <span className="font-medium text-foreground">{name}</span>
                {message.author.kind === "bot" ? <span className="text-xs text-muted-foreground">Bot</span> : null}
                <time dateTime={message.createdAt} className="text-xs text-muted-foreground">{formatRelativeTime(message.createdAt, now)}</time>
                <Button variant="ghost" size="icon-xs" aria-label={`Reply to ${name}`} onClick={() => onReply(message)}
                  className="ml-auto opacity-0 group-hover/message:opacity-100 focus-visible:opacity-100 pointer-coarse:opacity-100">
                  <IconArrowBackUp />
                </Button>
              </p>
              {message.replyToMessageId ? (
                <p className="truncate border-l-2 border-border pl-2 text-xs text-muted-foreground" data-reply-to={message.replyToMessageId}>
                  {replied ? <><span className="font-medium">{authorName(replied)}:</span> {plainMentionText(replied.text)}</> : "A message further up"}
                </p>
              ) : null}
              {message.author.kind === "bot" ? <BotMessageText text={message.text} /> : <MessageText text={message.text} />}
              <FileChips attachments={message.attachments} />
              {message.tasks.length > 0 ? (
                <ul aria-label="Bots asked" className="mt-1 flex flex-wrap gap-1.5">
                  {message.tasks.map((summary) => {
                    const task = taskLine(summary);
                    const open = isOpenTask(task.status);
                    return (
                      <li key={task.id} data-task-status={task.status} className={cn(
                        "flex items-center gap-1 rounded-full border border-border px-2 py-0.5 text-xs",
                        task.waitingForPerson && "border-primary text-primary",
                      )}>
                        <span className="font-medium">{botName(task.recipientBotId)}</span>
                        <span className="text-muted-foreground">· {taskStatusText(task)}</span>
                        {open ? (
                          <button type="button" aria-label={`Stop ${botName(task.recipientBotId)}`} disabled={stopping.has(task.id)} onClick={() => onStop(task.id)}
                            className="grid size-4 place-items-center rounded hover:bg-foreground/10 disabled:opacity-50">
                            <IconPlayerStop className="size-3" />
                          </button>
                        ) : null}
                      </li>
                    );
                  })}
                </ul>
              ) : null}
              {routing ? <p className="text-xs text-muted-foreground" data-routing={message.routing}>{routing}</p> : null}
            </div>
          </li>
        );
      })}
    </ol>
  );
}
import FileChips from "../chat/file-chips";

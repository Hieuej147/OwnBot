import { useState, type FormEvent } from "react";
import { Link } from "react-router-dom";
import { THREAD_TITLE_MAX_LENGTH } from "@ownbot/contracts";
import { IconDots, IconMail, IconPencil, IconTrash } from "@tabler/icons-react";
import type { Bot } from "../../lib/bots/types";
import type { Thread } from "../../lib/threads/queries";
import type { AvatarMotionId } from "../../lib/avatar/avatar-motion";
import { useDeleteChat, useRenameChat } from "../../lib/threads/mutations";
import { useMarkChatUnread } from "../../lib/threads/read-state";
import { formatRelativeTime } from "../../lib/time/relative-time";
import { cn } from "../../lib/utils";
import { Avatar } from "../bots/bot-avatar";
import { Button } from "../ui/button";
import { ConfirmDialog } from "../ui/confirm-dialog";
import { Dialog, DialogContent, DialogTitle } from "../ui/dialog";
import { DropdownMenu, DropdownMenuContent, DropdownMenuItem, DropdownMenuTrigger } from "../ui/dropdown-menu";
import { Input } from "../ui/input";
import { UnreadDot } from "./unread";

interface ChatRowProps {
  thread: Thread;
  /** The chat's bot; undefined while the bot list is still loading. */
  bot: Bot | undefined;
  href: string;
  active: boolean;
  now: number;
  motion: AvatarMotionId;
  wiggle: boolean;
  /** Called after the chat was deleted (the page leaves it when it is open). */
  onDeleted: (threadId: string) => void;
  onNavigate: () => void;
}

/**
 * One chat in the sidebar, after OpenBot's channel row (app/src/components/app-sidebar/channel.tsx,
 * MIT, © CopilotKit): the bot's avatar, the chat's title, the bot's name and the last activity. Its
 * menu renames or deletes the chat.
 */
export default function ChatRow({ thread, bot, href, active, now, motion, wiggle, onDeleted, onNavigate }: ChatRowProps) {
  const title = thread.title ?? "New chat";
  const [mode, setMode] = useState<"view" | "rename" | "delete">("view");
  const rename = useRenameChat();
  const remove = useDeleteChat();
  const unread = useMarkChatUnread(thread.id);

  function submitRename(event: FormEvent<HTMLFormElement>): void {
    event.preventDefault();
    const next = String(new FormData(event.currentTarget).get("title") ?? "").trim();
    if (!next || next === thread.title) { setMode("view"); return; }
    rename.mutate({ id: thread.id, title: next }, { onSuccess: () => setMode("view") });
  }

  return (
    <div className={cn("group/row relative flex items-center rounded-lg hover:bg-foreground/5", active && "bg-foreground/5")}>
      <Link to={href} onClick={onNavigate} aria-current={active ? "page" : undefined} className="flex min-w-0 flex-1 items-center gap-2.5 rounded-lg px-2 py-2 outline-none focus-visible:ring-3 focus-visible:ring-ring/50">
        {bot ? <Avatar bot={bot} size="sm" className="size-8" motion={motion} wiggle={wiggle} /> : <span aria-hidden="true" className="size-8 shrink-0 rounded-full bg-muted" />}
        <span className="flex min-w-0 flex-1 flex-col">
          <span className="flex items-baseline gap-2">
            {thread.unread && <UnreadDot />}
            <span className={cn("min-w-0 flex-1 truncate text-sm", thread.unread ? "font-bold" : "font-medium")}>{title}</span>
            <time dateTime={thread.updatedAt} className="shrink-0 text-xs text-muted-foreground">{formatRelativeTime(thread.updatedAt, now)}</time>
          </span>
          <span className="truncate text-xs text-muted-foreground">{bot?.name ?? " "}</span>
        </span>
      </Link>
      <DropdownMenu>
        <DropdownMenuTrigger
          render={<Button variant="ghost" size="icon-sm" aria-label={`Actions for ${title}`} className="mr-1 shrink-0 opacity-0 group-hover/row:opacity-100 focus-visible:opacity-100 data-popup-open:opacity-100 pointer-coarse:opacity-100" />}
        >
          <IconDots />
        </DropdownMenuTrigger>
        <DropdownMenuContent>
          <DropdownMenuItem disabled={unread.isPending} onClick={() => unread.mutate()}><IconMail />Mark as unread</DropdownMenuItem>
          <DropdownMenuItem onClick={() => { rename.reset(); setMode("rename"); }}><IconPencil />Rename…</DropdownMenuItem>
          <DropdownMenuItem variant="destructive" onClick={() => { remove.reset(); setMode("delete"); }}><IconTrash />Delete…</DropdownMenuItem>
        </DropdownMenuContent>
      </DropdownMenu>
      {unread.isError && <p role="alert" className="sr-only">Could not mark the chat unread.</p>}
      {mode === "rename" && (
        <Dialog open onOpenChange={(open) => { if (!open && !rename.isPending) setMode("view"); }}>
          <DialogContent className="max-w-md">
            <DialogTitle>Rename chat</DialogTitle>
            <form onSubmit={submitRename} className="flex flex-col gap-3">
              <Input name="title" aria-label="Chat title" defaultValue={thread.title ?? ""} maxLength={THREAD_TITLE_MAX_LENGTH} required autoFocus />
              {rename.isError ? <p role="alert" className="text-sm font-medium">Could not rename the chat.</p> : null}
              <div className="flex justify-end gap-2">
                <Button variant="ghost" disabled={rename.isPending} onClick={() => setMode("view")}>Cancel</Button>
                <Button type="submit" disabled={rename.isPending}>Rename</Button>
              </div>
            </form>
          </DialogContent>
        </Dialog>
      )}
      {mode === "delete" && (
        <ConfirmDialog
          title={`Delete “${title}”?`}
          description={bot?.runtime.kind === "agui_remote"
            ? "The chat leaves your list. OwnBot keeps its history and asks the external agent to delete its own data for this chat."
            : "The chat leaves your list. Its history is kept."}
          confirmLabel="Delete"
          busy={remove.isPending}
          error={remove.isError ? "Could not delete the chat." : null}
          onCancel={() => setMode("view")}
          onConfirm={() => remove.mutate(thread.id, { onSuccess: () => { setMode("view"); onDeleted(thread.id); } })}
        />
      )}
    </div>
  );
}

import type { AvatarMotionId } from "../../lib/avatar/avatar-motion";
import { useEffect, useRef, useState } from "react";
import { Link, useNavigate } from "react-router-dom";
import { IconChevronDown, IconPlus, IconX } from "@tabler/icons-react";
import type { Bot } from "../../lib/bots/types";
import { botChatPath, chatPath, newChatPath } from "../../app/routes";
import { useBotChats, useDefaultThread } from "../../lib/threads/queries";
import { useThreadTabs, visibleTabs, withoutTab } from "../../lib/threads/thread-tabs";
import { cn } from "../../lib/utils";
import ChatRow from "../threads/chat-row";
import { UnreadDot } from "../threads/unread";
import { Button } from "../ui/button";
import { Popover, PopoverContent, PopoverTrigger } from "../ui/popover";

const tabClass = (current: boolean) => cn(
  "flex h-8 max-w-48 items-center gap-1 rounded-t-lg border border-b-0 px-3 text-sm outline-none focus-visible:ring-3 focus-visible:ring-ring/50",
  // Tabs get narrower as more open, then the row scrolls. The open one keeps its width.
  current ? "shrink-0 border-border bg-background font-medium" : "min-w-24 border-transparent text-muted-foreground hover:bg-foreground/5",
);

/**
 * A bot's chats as browser tabs, with the main chat (the bot's default
 * thread) first and never closed, then the chats opened on this device, then `+` for a new chat and
 * a menu of every chat of the bot. Closing a tab keeps the chat; the menu opens it again.
 */
export default function ChatTabs({ bot, activeThreadId, activeTitle, now, chatMotion }: {
  bot: Bot;
  /** The open chat; undefined for a new chat that has no thread yet. */
  activeThreadId: string | undefined;
  /** The open chat's title, for a chat the list does not show (a group's execution chat). */
  activeTitle?: string | undefined;
  now: number;
  /** The motion of one of the bot's chats: its own run, or Idle. */
  chatMotion: (threadId: string) => AvatarMotionId;
}) {
  const navigate = useNavigate();
  const main = useDefaultThread(bot);
  const chats = useBotChats(bot.id);
  const { tabs, open, close } = useThreadTabs(bot.id);
  const [menuOpen, setMenuOpen] = useState(false);
  const mainId = main.data;
  const known = main.isSuccess;
  // An opened chat gets its tab, once the main chat is known (the main chat gets none).
  useEffect(() => { if (known && activeThreadId && activeThreadId !== mainId) open(activeThreadId); }, [known, activeThreadId, mainId, open]);

  const currentTab = useRef<HTMLSpanElement>(null);
  const byId = new Map((chats.data ?? []).map((thread) => [thread.id, thread]));
  const shown = visibleTabs({ tabs, chatIds: chats.data ? new Set(byId.keys()) : undefined, mainId, activeId: known ? activeThreadId : undefined });
  const onMain = activeThreadId !== undefined && activeThreadId === mainId;
  const drafting = activeThreadId === undefined;
  const others = (chats.data ?? []).filter((thread) => thread.id !== mainId);

  useEffect(() => { currentTab.current?.scrollIntoView({ block: "nearest", inline: "nearest" }); }, [activeThreadId, shown.length, chats.isSuccess]);

  function closeTab(id: string) {
    const { next } = withoutTab(shown, id);
    close(id);
    if (id === activeThreadId) void navigate(next ? chatPath(next) : botChatPath(bot.id));
  }

  return (
    <nav aria-label={`Chats with ${bot.name}`} className="flex h-9 shrink-0 items-end gap-0.5 border-b border-border px-2">
      <div className="flex min-w-0 items-end gap-0.5 overflow-x-auto [scrollbar-width:none]">
        <Link to={botChatPath(bot.id)} aria-current={onMain ? "page" : undefined} className={cn(tabClass(onMain), "min-w-0 shrink-0")}>
          {mainId && byId.get(mainId)?.unread && <UnreadDot />}
          <span className={cn("truncate", mainId && byId.get(mainId)?.unread && "font-bold")}>Main</span>
        </Link>
        {shown.map((id) => {
          const title = byId.get(id)?.title ?? (id === activeThreadId ? activeTitle : undefined) ?? "New chat";
          const current = id === activeThreadId;
          const unread = byId.get(id)?.unread;
          return (
            <span key={id} ref={current ? currentTab : undefined} className={cn(tabClass(current), "pr-1")}>
              <Link to={chatPath(id)} aria-current={current ? "page" : undefined} className="flex min-w-0 items-center gap-1 outline-none">
                {unread && <UnreadDot />}
                <span className={cn("truncate", unread && "font-bold")}>{title}</span>
              </Link>
              <button type="button" aria-label={`Close ${title}`} onClick={() => closeTab(id)}
                className="grid size-5 shrink-0 place-items-center rounded text-muted-foreground hover:bg-foreground/10 hover:text-foreground">
                <IconX className="size-3.5" />
              </button>
            </span>
          );
        })}
        {drafting ? (
          <span ref={currentTab} className={cn(tabClass(true), "pr-1")}>
            <span aria-current="page" className="truncate">New chat</span>
            <button type="button" aria-label="Close New chat" onClick={() => void navigate(shown.length > 0 ? chatPath(shown[shown.length - 1]!) : botChatPath(bot.id))}
              className="grid size-5 shrink-0 place-items-center rounded text-muted-foreground hover:bg-foreground/10 hover:text-foreground">
              <IconX className="size-3.5" />
            </button>
          </span>
        ) : null}
      </div>
      <Button variant="ghost" size="icon-sm" aria-label="New chat" className="mb-0.5 shrink-0" render={<Link to={newChatPath(bot.id)} />}>
        <IconPlus />
      </Button>
      <span className="flex-1" />
      <Popover open={menuOpen} onOpenChange={setMenuOpen}>
        <PopoverTrigger render={<Button variant="ghost" size="sm" aria-label={`All chats with ${bot.name}`} className="mb-0.5 shrink-0" />}>
          <span className="max-md:hidden">All chats</span>
          <IconChevronDown />
        </PopoverTrigger>
        <PopoverContent aria-label={`All chats with ${bot.name}`} align="end" className="flex max-h-[min(24rem,60dvh)] w-72 flex-col gap-px overflow-y-auto p-1">
          {chats.isPending ? <p role="status" className="p-2 text-sm text-muted-foreground">Loading chats…</p>
            : chats.isError ? <p role="alert" className="p-2 text-sm font-medium">Could not load chats.</p>
            : others.length === 0 ? <p className="p-2 text-sm text-muted-foreground">No other chats. Start one with <span aria-hidden="true">+</span>.</p>
            : others.map((thread) => (
              <ChatRow key={thread.id} thread={thread} bot={bot} href={chatPath(thread.id)} active={thread.id === activeThreadId} now={now}
                motion={chatMotion(thread.id)} onNavigate={() => setMenuOpen(false)}
                onDeleted={(id) => { close(id); if (id === activeThreadId) void navigate(botChatPath(bot.id)); }} />
            ))}
        </PopoverContent>
      </Popover>
    </nav>
  );
}

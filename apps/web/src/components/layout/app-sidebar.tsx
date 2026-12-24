import { paths, taskPath } from "../../app/routes";
import { useState, type ReactNode } from "react";
import { Link, NavLink } from "react-router-dom";
import { IconPlus, IconRobot, IconUsersGroup, IconX } from "@tabler/icons-react";
import { PROVIDER_NAMES } from "@ownbot/contracts";
import { UnreadChatCount } from "../threads/unread";
import type { Bot } from "../../lib/bots/types";
import type { AvatarMotionId } from "../../lib/avatar/avatar-motion";
import { useChannelList } from "../../lib/channels/queries";
import { formatRelativeTime } from "../../lib/time/relative-time";
import { cn } from "../../lib/utils";
import { Avatar } from "../bots/bot-avatar";
import SearchBox from "../search/search-box";
import { Button } from "../ui/button";
import { DropdownMenu, DropdownMenuContent, DropdownMenuItem, DropdownMenuTrigger } from "../ui/dropdown-menu";
import { IconButton } from "../ui/icon-button";
import { Skeleton } from "../ui/skeleton";

interface AppSidebarProps {
  bots: readonly Bot[];
  canManage: boolean;
  /** True while the bot list loads. */
  botsLoading: boolean;
  /** The bot whose chat is open, and the open group, highlighted. */
  activeBotId: string | null;
  activeChannelId: string | undefined;
  homeHref: string;
  botHref: (botId: string) => string;
  groupHref: (channelId: string) => string;
  /** Every group, also the archived ones. */
  groupsHref: string;
  now: number;
  motionOf: (bot: Bot) => AvatarMotionId;
  wigglingBotIds: ReadonlySet<string>;
  onNewBot: () => void;
  onNewGroup: () => void;
  onOpenSearchResult: (threadId: string, messageId: string) => void;
  /** Called when a link in the sidebar is followed (the mobile drawer closes). */
  onNavigate: () => void;
  /** Given in the mobile drawer, which needs its own close button. */
  onClose?: (() => void) | undefined;
  providerRail?: ReactNode;
  footer: ReactNode;
}

const rowClass = (active: boolean) => cn(
  "flex min-w-0 items-center gap-2.5 rounded-lg px-2 py-2 outline-none hover:bg-foreground/5 focus-visible:ring-3 focus-visible:ring-ring/50",
  active && "bg-foreground/5",
);

/**
 * The sidebar lists bots and groups. A bot opens its main
 * chat, whose other chats are tabs; `+` at the top makes a bot or a group. Search finds any message.
 */
export default function AppSidebar(props: AppSidebarProps) {
  const { bots, activeBotId, activeChannelId, now, motionOf, wigglingBotIds, onNavigate, onClose } = props;
  const [searching, setSearching] = useState(false);
  const groups = useChannelList(false, props.canManage);
  const channels = groups.data?.pages.flatMap((page) => page.channels) ?? [];
  const botsById = new Map(bots.map((bot) => [bot.id, bot]));

  return (
    <div className="flex min-h-0 flex-1 flex-col">
      <header className="flex h-12 shrink-0 items-center gap-1.5 px-2">
        <Link to={props.homeHref} onClick={onNavigate} className="rounded-md px-2 py-1 text-[14px] font-semibold tracking-tighter hover:bg-foreground/5">OwnBot</Link>
        <span className="flex-1" />
        {props.canManage && <DropdownMenu>
          <DropdownMenuTrigger render={<Button variant="ghost" size="icon" aria-label="New bot or group" />}>
            <IconPlus />
          </DropdownMenuTrigger>
          <DropdownMenuContent align="end" className="min-w-44">
            <DropdownMenuItem onClick={props.onNewBot}><IconRobot />New bot</DropdownMenuItem>
            <DropdownMenuItem onClick={props.onNewGroup}><IconUsersGroup />New group</DropdownMenuItem>
          </DropdownMenuContent>
        </DropdownMenu>}
        {onClose ? <IconButton label="Close sidebar" icon={<IconX />} onClick={onClose} /> : null}
      </header>
      <div className="px-2 pb-2">
        <SearchBox bots={[...bots]} onOpenResult={props.onOpenSearchResult} onActiveChange={setSearching} />
      </div>
      <div className="flex min-h-0 flex-1" hidden={searching}>
        {props.providerRail}
        <div className="min-w-0 flex-1 overflow-y-auto px-2">
          <nav aria-label="Workspace" className="flex gap-2 px-2 pb-3 text-sm font-medium">
            <Link to={props.homeHref} onClick={onNavigate} className="rounded-md px-2 py-1 hover:bg-foreground/5">Chats</Link>
            <NavLink to={taskPath()} onClick={onNavigate} className="rounded-md px-2 py-1 hover:bg-foreground/5 aria-[current=page]:bg-foreground/5">Tasks</NavLink>
            <NavLink to={paths.files} onClick={onNavigate} className="rounded-md px-2 py-1 hover:bg-foreground/5 aria-[current=page]:bg-foreground/5">Files</NavLink>
          </nav>
          <nav aria-label="Bots" className="flex flex-col gap-px pb-2">
            <h2 className="px-2 pt-1 pb-1 text-xs font-medium text-muted-foreground">Bots</h2>
            {props.botsLoading ? <Skeleton className="h-11 w-full" /> : bots.length === 0 ? (
              <p className="px-2 text-sm text-muted-foreground">No bots yet.</p>
            ) : bots.map((bot) => {
              const active = bot.id === activeBotId;
              return (
                <Link key={bot.id} to={props.botHref(bot.id)} onClick={onNavigate} aria-current={active ? "page" : undefined} className={rowClass(active)}>
                  <Avatar bot={bot} size="sm" className="size-8" motion={motionOf(bot)} wiggle={bot.lastActivityAt !== null && wigglingBotIds.has(bot.id)} />
                  <span className="flex min-w-0 flex-1 flex-col">
                    <span className="flex items-baseline gap-2">
                      <span className="min-w-0 flex-1 truncate text-sm font-medium">{bot.name}</span>
                      {bot.lastActivityAt ? <time dateTime={bot.lastActivityAt} className="shrink-0 text-xs text-muted-foreground">{formatRelativeTime(bot.lastActivityAt, now)}</time> : null}
                    </span>
                    <span className="truncate text-xs text-muted-foreground">
                      {bot.lastMessagePreview ?? (bot.runtime.kind === "cli" ? (bot.runtime.provider ? PROVIDER_NAMES[bot.runtime.provider] : "Choose a provider") : "Remote bot")}
                    </span>
                  </span>
                  <UnreadChatCount count={bot.unreadChats} />
                  {bot.pendingApprovals > 0 ? <span aria-label={`${bot.pendingApprovals} waiting for approval`} className="rounded-full bg-primary px-1.5 text-xs text-primary-foreground">{bot.pendingApprovals}</span> : null}
                </Link>
              );
            })}
          </nav>
          {props.canManage && <nav aria-label="Groups" className="flex flex-col gap-px pb-2">
            <h2 className="flex items-center px-2 pt-1 pb-1 text-xs font-medium text-muted-foreground">
              <span className="flex-1">Groups</span>
              <Link to={props.groupsHref} onClick={onNavigate} className="rounded px-1 hover:bg-foreground/5 hover:text-foreground">All</Link>
            </h2>
            {groups.isPending ? <Skeleton className="h-11 w-full" /> : groups.isError && channels.length === 0 ? (
              <div className="flex flex-col items-start gap-1 px-2">
                <p role="alert" className="text-sm font-medium">Could not load groups.</p>
                <Button variant="outline" size="xs" onClick={() => void groups.refetch()}>Try again</Button>
              </div>
            ) : channels.length === 0 ? (
              <p className="px-2 text-sm text-pretty text-muted-foreground">No groups yet. Make one with <span aria-hidden="true">+</span> above.</p>
            ) : channels.map((channel) => {
              const active = channel.id === activeChannelId;
              return (
                <Link key={channel.id} to={props.groupHref(channel.id)} onClick={onNavigate} aria-current={active ? "page" : undefined} className={rowClass(active)}>
                  <span aria-hidden="true" className="flex w-8 shrink-0 -space-x-5">
                    {channel.members.length === 0
                      ? <span className="grid size-8 place-items-center rounded-full bg-muted"><IconUsersGroup className="size-4" /></span>
                      : channel.members.slice(0, 2).map((member) => {
                        const bot = botsById.get(member.botId);
                        return bot ? <Avatar key={member.botId} bot={bot} size="sm" className="size-8 rounded-full ring-2 ring-sidebar" /> : null;
                      })}
                  </span>
                  <span className="flex min-w-0 flex-1 flex-col">
                    <span className="flex items-baseline gap-2">
                      <span className="min-w-0 flex-1 truncate text-sm font-medium">{channel.name}</span>
                      <time dateTime={channel.updatedAt} className="shrink-0 text-xs text-muted-foreground">{formatRelativeTime(channel.updatedAt, now)}</time>
                    </span>
                    <span className="truncate text-xs text-muted-foreground">{channel.members.length === 0 ? "No bots" : channel.members.map((member) => member.name).join(", ")}</span>
                  </span>
                </Link>
              );
            })}
            {groups.hasNextPage ? <Button variant="ghost" size="sm" disabled={groups.isFetchingNextPage} onClick={() => void groups.fetchNextPage()}>{groups.isFetchingNextPage ? "Loading…" : "Load more groups"}</Button> : null}
          </nav>}
        </div>
      </div>
      <footer className="shrink-0 border-t border-sidebar-border p-2">{props.footer}</footer>
    </div>
  );
}

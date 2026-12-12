import { Link } from "react-router-dom";
import type { Bot } from "../../lib/bots/types";
import { useChannelList } from "../../lib/channels/queries";
import { formatRelativeTime } from "../../lib/time/relative-time";
import { Avatar } from "../bots/bot-avatar";
import { Button } from "../ui/button";
import { Skeleton } from "../ui/skeleton";

/** The person's groups, each with its members' avatars, a page at a time. */
export default function ChannelList({ bots, now, groupHref, archived = false }: { bots: readonly Bot[] | undefined; now: number; groupHref: (channelId: string) => string; archived?: boolean }) {
  const list = useChannelList(archived);
  const botsById = new Map((bots ?? []).map((bot) => [bot.id, bot]));
  const channels = list.data?.pages.flatMap((page) => page.channels) ?? [];
  if (list.isPending) return <div role="status" aria-label="Loading groups" className="flex flex-col gap-2">{Array.from({ length: 3 }, (_, index) => <Skeleton key={index} className="h-14 w-full" />)}</div>;
  if (list.isError && channels.length === 0) {
    return (
      <div className="flex flex-col items-start gap-2">
        <p role="alert" className="text-sm font-medium">Could not load groups.</p>
        <Button variant="outline" size="sm" onClick={() => void list.refetch()}>Try again</Button>
      </div>
    );
  }
  if (channels.length === 0) return <p className="rounded-lg border border-dashed border-border px-3 py-8 text-center text-sm text-muted-foreground">{archived ? "No archived groups." : "No groups yet."}</p>;
  return (
    <nav aria-label="Groups" className="flex flex-col gap-px">
      {channels.map((channel) => (
        <Link key={channel.id} to={groupHref(channel.id)} className="flex items-center gap-3 rounded-lg px-2 py-2 hover:bg-foreground/5">
          <span aria-hidden="true" className="flex w-16 shrink-0 -space-x-4">
            {channel.members.slice(0, 3).map((member) => {
              const bot = botsById.get(member.botId);
              return bot ? <Avatar key={member.botId} bot={bot} size="sm" className="rounded-full ring-2 ring-background" /> : null;
            })}
          </span>
          <span className="flex min-w-0 flex-1 flex-col">
            <span className="truncate text-sm font-medium">{channel.name}</span>
            <span className="truncate text-xs text-muted-foreground">{channel.members.length === 0 ? "No bots" : channel.members.map((member) => member.name).join(", ")}</span>
          </span>
          <time dateTime={channel.updatedAt} className="shrink-0 text-xs text-muted-foreground">{formatRelativeTime(channel.updatedAt, now)}</time>
        </Link>
      ))}
      {list.hasNextPage ? <Button variant="ghost" size="sm" disabled={list.isFetchingNextPage} onClick={() => void list.fetchNextPage()}>{list.isFetchingNextPage ? "Loading…" : "Load more groups"}</Button> : null}
    </nav>
  );
}

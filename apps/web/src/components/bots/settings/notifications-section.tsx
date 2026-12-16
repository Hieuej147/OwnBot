import { Link } from "react-router-dom";
import { chatPath } from "../../../app/routes";
import { useNotifications } from "../../../lib/notifications/use-notifications";
import { Button } from "../../ui/button";

export default function NotificationsSection({ botId }: { botId?: string }) {
  const { page: query, health: status, bots, mark, refresh } = useNotifications(botId);
  const page = query.data ? { ...query.data.pages[0]!, notifications: query.data.pages.flatMap((page) => page.notifications) } : undefined;
  const health = status.data;
  const error = query.isError || status.isError || mark.isError;
  const busy = mark.isPending || query.isFetching;
  return <div className="grid min-w-0 gap-3 break-words">
    {error && <p role="alert">Could not load notifications or worker status.</p>}
    <section aria-label="Worker status" className="rounded-xl border border-border p-3 text-sm">{health ? <><p>{health.ready ? "Worker online" : "Worker offline"} · {health.workers} active</p><p>Queued runs: {health.queued} · Unpublished jobs: {health.unpublished}</p><p>Pending replies: {health.pendingDeliveries} · Uncertain replies: {health.uncertainDeliveries}</p><p className="text-xs text-muted-foreground">A worker is offline after 15 seconds without a successful heartbeat. Queue counts show your work only.</p></> : "Loading worker status…"}</section>
    <p>{page ? `${page.unread} unread notifications` : "Loading notifications…"}</p>
    {page?.notifications.map((row) => <article key={row.id} className="grid min-w-0 gap-1 rounded-xl border border-border p-3 text-sm">
      {!botId && <p className="text-xs text-muted-foreground">{bots.find((bot) => bot.id === row.botId)?.name ?? "Archived bot"}</p>}
      <p className={row.read ? "text-muted-foreground" : "font-semibold"}>{row.title}</p>
      {row.preview && <p className="whitespace-pre-wrap">{row.preview}</p>}
      <time dateTime={row.createdAt}>{new Date(row.createdAt).toLocaleString()}</time>
      <Link className="underline" to={chatPath(row.threadId)}>Open run thread</Link>
      {row.externalSkipped > 0 && <p>{row.externalSkipped} external destinations unavailable. Check Messaging settings and send a verified message first.</p>}
      <Button disabled={busy} variant="ghost" onClick={() => mark.mutate({ id: row.id, read: !row.read })}>{row.read ? "Mark unread" : "Mark read"}</Button>
    </article>)}
    {query.hasNextPage && <Button disabled={busy} variant="outline" onClick={() => void query.fetchNextPage()}>Load older notifications</Button>}
    <Button disabled={busy} variant="outline" onClick={refresh}>Refresh notifications</Button>
  </div>;
}

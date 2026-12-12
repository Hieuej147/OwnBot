import { useComputerActivity } from "../../lib/panel/computer-owner";

export function ComputerActivity({ botId }: { botId: string }) {
  const activity = useComputerActivity(botId);
  if (activity.isError) return <p role="alert" className="text-sm text-muted-foreground">Could not load computer activity.</p>;
  if (activity.isPending) return <p role="status" className="text-sm text-muted-foreground">Loading activity…</p>;
  if (!activity.data.items.length) return <p className="text-sm text-muted-foreground">No computer commands yet.</p>;
  return <ol className="min-h-0 space-y-3 overflow-auto">
    {activity.data.items.map((item) => <li key={item.id} className="rounded-md border border-border p-3 text-sm">
      <div className="flex flex-wrap justify-between gap-1">
        <span>Command <span className="text-muted-foreground">{item.status}{item.exitCode != null ? ` (exit ${item.exitCode})` : ""}</span></span>
        <time dateTime={item.createdAt} className="text-muted-foreground">{new Date(item.createdAt).toLocaleString()}</time>
      </div>
      {item.command && <pre className="mt-2 whitespace-pre-wrap break-all text-xs"><code>{item.command}</code></pre>}
      {item.output && <pre className="mt-2 whitespace-pre-wrap break-all rounded bg-muted p-2 text-xs">{item.output}</pre>}
      {item.truncated && <p className="mt-1 text-xs text-muted-foreground">Output truncated</p>}
    </li>)}
  </ol>;
}

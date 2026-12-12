import { useState } from "react";
import { listBindings } from "../../../api/messaging";
import { Button } from "../../ui/button";

export default function NotificationTargets({ botId, selected, onChange }: { botId: string; selected: string[]; onChange: (ids: string[]) => void }) {
  const [bindings, setBindings] = useState<Awaited<ReturnType<typeof listBindings>>>();
  const [error, setError] = useState(false);
  return <div className="grid gap-2 text-xs">
    <p>External notification destinations: {selected.length}. Only allowed senders with automatic replies enabled can receive notifications. A verified incoming message establishes the destination.</p>
    <Button size="sm" variant="outline" onClick={() => { void listBindings(botId).then((rows) => { setBindings(rows); setError(false); }).catch(() => setError(true)); }}>Choose Slack / Teams destinations</Button>
    {error && <p role="alert">Could not load messaging destinations.</p>}
    {bindings?.map((row) => <label key={row.id} className="flex gap-2"><input type="checkbox" checked={selected.includes(row.id)} disabled={(!row.enabled || !row.replyEnabled) && !selected.includes(row.id)} onChange={(event) => onChange(event.target.checked ? [...selected, row.id] : selected.filter((id) => id !== row.id))} />{row.provider}: {row.channelId} / {row.senderId}{!row.enabled || !row.replyEnabled ? " (unavailable)" : ""}</label>)}
    {bindings?.length === 0 && <p>Configure and allow a sender in Messaging first.</p>}
    {selected.length > 0 && <Button size="sm" variant="ghost" onClick={() => onChange([])}>Clear external destinations</Button>}
  </div>;
}

import { Button } from "../../components/ui/button";

export function TaskFailedNotice({ reason, busy, onRetry }: { reason: string | null; busy: boolean; onRetry: () => void }) {
  return <div role="status" className="mb-3 flex items-center justify-between gap-3 rounded-xl border border-destructive/25 bg-destructive/5 p-3 text-sm">
    <div className="min-w-0"><p className="font-medium text-destructive">The task run failed</p>
      <p className="break-words">{reason ?? "Something went wrong during the run."}</p>
    </div>
    <Button size="sm" variant="outline" disabled={busy} onClick={onRetry}>Try again</Button>
  </div>;
}

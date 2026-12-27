import type { ComponentProps } from "react";
import { Avatar } from "../../components/bots/bot-avatar";
import { Button } from "../../components/ui/button";

export function TaskFailedNotice({ bot, reason, busy, onRetry }: { bot: ComponentProps<typeof Avatar>["bot"]; reason: string | null; busy: boolean; onRetry: () => void }) {
  return <div role="status" className="mb-3 flex items-center justify-between gap-3 rounded-xl border border-destructive/25 bg-destructive/5 p-3 text-sm">
    <Avatar bot={bot} size="sm" className="size-6 shrink-0" motion="failed" aria-hidden="true" />
    <div className="min-w-0 grow"><p className="font-medium text-destructive">The task run failed</p>
      <p className="break-words">{reason ?? "Something went wrong during the run."}</p>
    </div>
    <Button size="sm" variant="outline" disabled={busy} onClick={onRetry}>Try again</Button>
  </div>;
}

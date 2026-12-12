import { IconDots, IconLayersSubtract } from "@tabler/icons-react";
import type { ThreadHistoryResponse } from "@ownbot/contracts";
import { useCompactThreadContext } from "../../lib/threads/mutations";
import { Button } from "../ui/button";
import { DropdownMenu, DropdownMenuContent, DropdownMenuItem, DropdownMenuTrigger } from "../ui/dropdown-menu";
import { Tooltip, TooltipContent, TooltipTrigger } from "../ui/tooltip";

type Context = NonNullable<ThreadHistoryResponse["contextCompaction"]>;
const MIN_MANUAL_COMPACTION_SHARE = 0.2;

export default function ContextMenu({ threadId, context, busy }: { threadId: string; context: Context; busy: boolean }) {
  const compact = useCompactThreadContext();
  const { usage, supported, awaitingApproval } = context;
  const share = usage ? usage.usedTokens / usage.contextWindow : null;
  const percent = share === null ? null : Math.round(share * 100);
  const lowUsage = share !== null && share < MIN_MANUAL_COMPACTION_SHARE;
  const detail = usage ? `${usage.usedTokens.toLocaleString()} / ${usage.contextWindow.toLocaleString()} tokens` : "Context usage unavailable";
  return (
    <>
      {supported && (
        <Tooltip>
          <TooltipTrigger render={<span tabIndex={0} />} className="self-center rounded px-1 text-xs tabular-nums text-muted-foreground"
            aria-label="Context usage" title={detail} role={percent === null ? undefined : "meter"}
            aria-valuemin={percent === null ? undefined : 0} aria-valuemax={percent === null ? undefined : 100}
            aria-valuenow={percent === null ? undefined : Math.min(percent, 100)} aria-valuetext={detail}>
            {percent === null ? "—" : `${percent}%`}
          </TooltipTrigger>
          <TooltipContent>{detail}</TooltipContent>
        </Tooltip>
      )}
      <DropdownMenu>
        <DropdownMenuTrigger render={<Button type="button" variant="ghost" size="icon" aria-label="Composer menu" />}>
          <IconDots />
        </DropdownMenuTrigger>
        <DropdownMenuContent side="top">
          <DropdownMenuItem disabled={!supported || busy || awaitingApproval || compact.isPending || lowUsage} onClick={() => compact.mutate(threadId)}>
            <IconLayersSubtract /> Compact context
          </DropdownMenuItem>
          {supported && lowUsage && <p className="px-2 py-1 text-xs text-muted-foreground">Nothing to compact yet.</p>}
        </DropdownMenuContent>
      </DropdownMenu>
      {compact.isError && <p role="alert" className="absolute bottom-full right-0 mb-1 text-xs text-muted-foreground">
        Could not start compaction. Try again when the chat is idle.
      </p>}
    </>
  );
}

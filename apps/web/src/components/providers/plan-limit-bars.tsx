import type { ProviderUsageWindow } from "@ownbot/contracts";
import { orderedUsageWindows, planLimit, usageName } from "../../lib/providers/usage";
import { cn } from "../../lib/utils";

const colors = {
  normal: "text-foreground",
  warning: "text-amber-700 dark:text-amber-400",
  critical: "text-destructive",
} as const;

const resetDate = new Intl.DateTimeFormat(undefined, {
  month: "short", day: "numeric", hour: "numeric", minute: "2-digit", timeZoneName: "short",
});

export function PlanLimitRing({ window, inner }: { window: ProviderUsageWindow; inner: boolean }) {
  const { remaining, tone } = planLimit(window.usedPercent);
  return <span
    aria-hidden="true"
    data-usage-window={window.kind}
    className={cn("pointer-events-none absolute rounded-full", colors[tone], inner ? "inset-1" : "inset-0")}
    style={{
      backgroundImage: `conic-gradient(currentColor ${remaining}%, var(--border) 0)`,
      maskImage: "radial-gradient(farthest-side, transparent calc(100% - 2.5px), black calc(100% - 2px))",
    }}
  />;
}

function PlanLimitRow({ window }: { window: ProviderUsageWindow }) {
  const { remaining, tone } = planLimit(window.usedPercent);
  const name = usageName(window);
  const resetAt = window.resetsAt === undefined ? undefined : new Date(window.resetsAt * 1000);
  return (
    <li className="grid grid-cols-[minmax(0,1fr)_auto] items-center gap-x-4 gap-y-1.5">
      <span className="font-medium">{name}</span>
      <span className={cn("text-right font-medium tabular-nums", colors[tone])}>{remaining}% left</span>
      <div role="meter" aria-label={name} aria-valuemin={0} aria-valuemax={100} aria-valuenow={remaining}
        aria-valuetext={`${remaining}% left`} className="col-span-2 h-1.5 overflow-hidden rounded-full bg-muted">
        <div className={cn("h-full rounded-full bg-current", colors[tone])} style={{ width: `${remaining}%` }} />
      </div>
      <span className="col-span-2 text-xs text-muted-foreground">
        {resetAt ? <>Resets <time dateTime={resetAt.toISOString()}>{resetDate.format(resetAt)}</time></> : "Reset time unavailable"}
      </span>
    </li>
  );
}

export function PlanLimitBars({ windows }: { windows: readonly ProviderUsageWindow[] }) {
  return (
    <ul aria-label="Plan limits" className="grid w-full gap-3 text-sm">
      {orderedUsageWindows(windows).map((window) => <PlanLimitRow key={window.kind} window={window} />)}
    </ul>
  );
}

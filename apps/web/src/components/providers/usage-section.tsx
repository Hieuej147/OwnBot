import { useId, useState } from "react";
import type { ProviderId, UsageResponse } from "@ownbot/contracts";
import { providerUsageAnchor } from "../../app/routes";
import { formatTokenCount, formatUsd, rangeFor } from "../../lib/usage/format";
import { useUsage, type UsageBotGroup } from "../../lib/usage/queries";
import { Button } from "../ui/button";
import { Select } from "../ui/select";
import { Badge, SettingsGroup, SettingsRow } from "../ui/settings-rows";
import { UsageChart } from "./usage-chart";

const ranges = [7, 30, 90] as const;

function UsageTotals({ totals }: { totals: UsageResponse["totals"] }) {
  const metrics = [
    { label: "Calls", value: formatTokenCount(totals.calls) },
    { label: "Input tokens", value: formatTokenCount(totals.inputTokens) },
    { label: "Output tokens", value: formatTokenCount(totals.outputTokens) },
    { label: "Cost (USD)", value: formatUsd(totals.costUsd) },
  ];
  return (
    <dl aria-label="Usage totals" className="grid grid-cols-2 gap-x-4 gap-y-2 px-4 py-3 sm:grid-cols-4">
      {metrics.map(({ label, value }) => (
        <div key={label}>
          <dt className="text-xs text-muted-foreground">{label}</dt>
          <dd className="text-base font-semibold tabular-nums">{value}</dd>
        </div>
      ))}
    </dl>
  );
}

function UsageByBot({ groups }: { groups: UsageBotGroup[] }) {
  return (
    <div tabIndex={0} role="region" aria-label="Usage breakdown" className="overflow-x-auto rounded-b-xl focus-visible:outline-2 focus-visible:outline-ring">
      <table className="w-full text-left text-sm">
        <caption className="sr-only">Usage by bot</caption>
        <thead className="bg-muted/40 text-xs text-muted-foreground">
          <tr>
            <th scope="col" className="px-4 py-2 font-medium">Bot</th>
            <th scope="col" className="px-2 py-2 text-right font-medium">Calls</th>
            <th scope="col" className="px-2 py-2 text-right font-medium">Input tokens</th>
            <th scope="col" className="px-2 py-2 text-right font-medium">Output tokens</th>
            <th scope="col" className="px-4 py-2 text-right font-medium">Cost (USD)</th>
          </tr>
        </thead>
        <tbody className="divide-y">
          {groups.map((group) => (
            <tr key={group.botId}>
              <th scope="row" className="px-4 py-2 font-medium wrap-anywhere">
                {group.botName ?? "Deleted bot"}{group.botArchived && <> <Badge>Archived</Badge></>}
              </th>
              <td className="px-2 py-2 text-right tabular-nums">{formatTokenCount(group.calls)}</td>
              <td className="px-2 py-2 text-right tabular-nums">{formatTokenCount(group.inputTokens)}</td>
              <td className="px-2 py-2 text-right tabular-nums">{formatTokenCount(group.outputTokens)}</td>
              <td className="px-4 py-2 text-right tabular-nums">{formatUsd(group.costUsd)}</td>
            </tr>
          ))}
        </tbody>
      </table>
    </div>
  );
}

export function UsageSection({ provider }: { provider?: ProviderId | undefined }) {
  const rangeId = useId();
  const [days, setDays] = useState(30);
  const range = rangeFor(days);
  const usage = useUsage(range, "bot", provider);
  const daily = useUsage(range, "day", provider);
  const totals = usage.data?.totals;
  const bots = usage.data?.groups.filter((group) => "botId" in group) ?? [];
  const daysWithUsage = daily.data?.groups.filter((group) => "day" in group);

  return (
    <section id={providerUsageAnchor} tabIndex={-1} aria-labelledby="usage-report-title" className="scroll-mt-4 space-y-3">
      <div className="flex flex-wrap items-start justify-between gap-x-4 gap-y-2">
        <div className="min-w-0">
          <h2 id="usage-report-title" className="text-base font-semibold">Usage report</h2>
          <p className="text-sm text-muted-foreground">Recorded calls by bot and day.</p>
        </div>
        <label htmlFor={rangeId} className="sr-only">Usage date range</label>
        <Select id={rangeId} value={days} onChange={(event) => setDays(Number(event.target.value))} className="h-8 w-auto">
          {ranges.map((days) => <option key={days} value={days}>Last {days} days</option>)}
        </Select>
      </div>
      <p className="text-xs text-muted-foreground">{range.from} to {range.to} (UTC)</p>
      <SettingsGroup>
        {usage.isPending && <SettingsRow label={<span role="status">Loading usage…</span>} />}
        {usage.isError && <SettingsRow label={<span role="alert">Could not load usage.</span>}
          control={<Button variant="outline" size="sm" onClick={() => void usage.refetch()}>Try again</Button>} />}
        {usage.data && <>
          <UsageTotals totals={usage.data.totals} />
          {bots.length > 0 ? <UsageByBot groups={bots} /> : <SettingsRow label="No usage in this range." />}
        </>}
      </SettingsGroup>
      {daily.isError && <SettingsGroup>
        <SettingsRow label={<span role="alert">Could not load daily usage.</span>}
          control={<Button variant="outline" size="sm" onClick={() => void daily.refetch()}>Try again</Button>} />
      </SettingsGroup>}
      {!!daysWithUsage?.length && <UsageChart {...range} groups={daysWithUsage} />}
      {totals && (totals.usageMissingCalls > 0 || totals.costUnknownCalls > 0) && (
        <ul className="space-y-1 text-xs text-muted-foreground">
          {totals.usageMissingCalls > 0 && <li>Token counts unavailable for {formatTokenCount(totals.usageMissingCalls)} calls.</li>}
          {totals.costUnknownCalls > 0 && <li>Cost unknown for {formatTokenCount(totals.costUnknownCalls)} calls.</li>}
        </ul>
      )}
    </section>
  );
}

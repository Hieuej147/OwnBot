import { formatTokenCount, toDailyBars } from "../../lib/usage/format";
import type { UsageDayGroup } from "../../lib/usage/queries";

export function UsageChart({ from, to, groups }: { from: string; to: string; groups: UsageDayGroup[] }) {
  const bars = toDailyBars(from, to, groups);
  const maxCalls = Math.max(1, ...bars.map((bar) => bar.calls));
  const highest = bars.reduce((best, bar) => (bar.calls > best.calls ? bar : best), bars[0]!);
  const summary = `Daily calls from ${from} through ${to}; the busiest day was ${highest.day} with ${highest.calls} calls.`;
  const chartWidth = 960;
  const chartHeight = 200;
  const top = 12;
  const baseline = 164;
  const usableHeight = baseline - top;
  const step = chartWidth / Math.max(1, bars.length);
  const barWidth = Math.max(2, Math.min(24, step * 0.64));

  return (
    <section aria-labelledby="daily-usage-title" className="relative overflow-hidden rounded-2xl border border-border bg-surface p-4 shadow-card sm:p-6">
      <div className="mb-4">
        <h3 id="daily-usage-title" className="font-semibold">Daily calls</h3>
      </div>
      <svg role="img" aria-label={summary} viewBox={`0 0 ${chartWidth} ${chartHeight}`} className="block w-full overflow-visible">
        <line x1="0" y1={baseline} x2={chartWidth} y2={baseline} stroke="currentColor" strokeOpacity="0.2" />
        {bars.map((bar, index) => {
          const height = bar.calls === 0 ? 0 : Math.max(2, (bar.calls / maxCalls) * usableHeight);
          return (
            <rect
              key={bar.day}
              x={index * step + (step - barWidth) / 2}
              y={baseline - height}
              width={barWidth}
              height={height}
              rx="3"
              fill="currentColor"
              className="text-brand"
            >
              <title>{`${bar.day}: ${bar.calls} calls, ${formatTokenCount(bar.tokens)} tokens`}</title>
            </rect>
          );
        })}
      </svg>
      {/* sr-only keeps its caption on one line, so the table is wider than the page; the relative
          section is its containing block and overflow-hidden clips it there. */}
      <table className="sr-only">
        <caption>Daily usage from {from} through {to} in UTC</caption>
        <thead>
          <tr><th scope="col">Day</th><th scope="col">Calls</th><th scope="col">Tokens</th></tr>
        </thead>
        <tbody>
          {bars.map((bar) => (
            <tr key={bar.day}><th scope="row">{bar.day}</th><td>{bar.calls}</td><td>{bar.tokens}</td></tr>
          ))}
        </tbody>
      </table>
    </section>
  );
}

import type { UsageDayGroup } from "./queries";

interface DailyBar {
  day: string;
  calls: number;
  tokens: number;
}

const DAY_MS = 86_400_000;
const tokenFormatter = new Intl.NumberFormat("en-US", { maximumFractionDigits: 0 });
const usdFormatter = new Intl.NumberFormat("en-US", {
  style: "currency",
  currency: "USD",
  minimumFractionDigits: 2,
  maximumFractionDigits: 6,
});

export function rangeFor(days: number, today: Date = new Date()): { from: string; to: string } {
  const to = today.toISOString().slice(0, 10);
  const from = new Date(Date.parse(`${to}T00:00:00.000Z`) - (days - 1) * DAY_MS).toISOString().slice(0, 10);
  return { from, to };
}

export function formatTokenCount(count: number): string {
  return tokenFormatter.format(count);
}

export function formatUsd(amount: number | null): string {
  return amount === null ? "Unknown" : usdFormatter.format(amount);
}

export function toDailyBars(from: string, to: string, dayGroups: UsageDayGroup[]): DailyBar[] {
  const groups = new Map(dayGroups.map((group) => [group.day, group]));
  const bars: DailyBar[] = [];
  const firstDay = Date.parse(`${from}T00:00:00.000Z`);
  const lastDay = Date.parse(`${to}T00:00:00.000Z`);

  for (let day = firstDay; day <= lastDay; day += DAY_MS) {
    const dayString = new Date(day).toISOString().slice(0, 10);
    const group = groups.get(dayString);
    bars.push({
      day: dayString,
      calls: group?.calls ?? 0,
      tokens: group ? group.inputTokens + group.outputTokens : 0,
    });
  }

  return bars;
}

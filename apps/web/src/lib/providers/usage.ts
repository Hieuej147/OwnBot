import type { ProviderUsageWindow } from "@ownbot/contracts";

export function usageName(window: ProviderUsageWindow) {
  const minutes = window.durationMinutes;
  if (!minutes) return window.kind === "primary" ? "Primary window" : "Secondary window";
  if (minutes === 300) return "Session (5 hours)";
  if (minutes === 10080) return "Weekly";
  if (minutes % 1440 === 0) return `${minutes / 1440}-day window`;
  if (minutes % 60 === 0) return `${minutes / 60}-hour window`;
  return `${minutes}-minute window`;
}

export function planLimit(usedPercent: number) {
  const remaining = Math.max(0, Math.round(100 - usedPercent));
  const tone = remaining < 10 ? "critical" : remaining < 30 ? "warning" : "normal";
  return { remaining, tone } as const;
}

export function orderedUsageWindows(windows: readonly ProviderUsageWindow[]) {
  return (["primary", "secondary"] as const).flatMap((kind) => windows.find((window) => window.kind === kind) ?? []);
}

export function formatElapsed(milliseconds: number) {
  const seconds = Math.max(0, Math.round(milliseconds / 1000));
  if (seconds < 60) return `${seconds}s`;
  return `${Math.floor(seconds / 60)}m ${String(seconds % 60).padStart(2, "0")}s`;
}

/** A finished span uses its recorded end, and a live span uses the current time. */
export function traceDuration(
  timing: { startedAt: number; completedAt?: number | undefined } | undefined,
  running: boolean,
  now: number,
): string | undefined {
  if (!timing || !Number.isFinite(timing.startedAt)) return;
  const end = timing.completedAt ?? (running ? now : undefined);
  if (end !== undefined && Number.isFinite(end)) return formatElapsed(end - timing.startedAt);
}

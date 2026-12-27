function formatElapsed(milliseconds: number) {
  const seconds = Math.max(0, Math.round(milliseconds / 1000));
  if (seconds < 60) return `${seconds}s`;
  return `${Math.floor(seconds / 60)}m ${String(seconds % 60).padStart(2, "0")}s`;
}

export function reasoningLine(
  part: { timing?: { startedAt: number; completedAt?: number | undefined } | undefined },
  status: { type: string },
  interrupted: boolean,
) {
  const { timing } = part;
  const running = status.type === "running" && timing?.completedAt === undefined && !interrupted;
  const elapsed = timing?.completedAt === undefined ? undefined : timing.completedAt - timing.startedAt;
  const label = running ? "Thinking" : interrupted ? "Stopped thinking" :
    elapsed !== undefined && Number.isFinite(elapsed) ? `Thought for ${formatElapsed(elapsed)}` : "Thought";
  return { label, running };
}

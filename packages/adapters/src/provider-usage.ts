import { ProviderUsageWindowSchema, reportsProviderUsage, type ProviderId, type ProviderUsageWindow } from "@ownbot/adapter-kit";

const MAX_LINE = 64 * 1024;

function record(value: unknown): Record<string, unknown> | undefined {
  return value && typeof value === "object" && !Array.isArray(value) ? value as Record<string, unknown> : undefined;
}

function usageWindow(
  kind: ProviderUsageWindow["kind"], observedAt: number, percent: unknown, duration: unknown, reset: unknown,
): ProviderUsageWindow[] {
  if (typeof percent !== "number" || !Number.isFinite(percent) || percent < 0) return [];
  const parsed = ProviderUsageWindowSchema.safeParse({
    kind, observedAt, usedPercent: percent,
    ...(typeof duration === "number" && Number.isInteger(duration) && duration > 0 && duration <= 525_600
      ? { durationMinutes: duration } : {}),
    ...(typeof reset === "number" && Number.isInteger(reset) && reset > 0 && reset <= 253_402_300_799
      ? { resetsAt: reset } : {}),
  });
  return parsed.success ? [parsed.data] : [];
}

export function parseProviderUsage(id: ProviderId, frame: unknown, observedAt: number): ProviderUsageWindow[] {
  const message = record(frame);
  if (id === "claude" && message?.type === "rate_limit_event") {
    const info = record(message.rate_limit_info);
    const unified = record(info?.unifiedWindows);
    return (["five_hour", "seven_day"] as const).flatMap((name, index) => {
      const window = record(unified?.[name]) ?? (info?.rateLimitType === name ? info : undefined);
      const fraction = window?.utilization;
      const reset = window?.resetsAt;
      return usageWindow(index === 0 ? "primary" : "secondary", observedAt,
        typeof fraction === "number" ? fraction * 100 : undefined,
        index === 0 ? 300 : 10_080,
        typeof reset === "number" && reset > 100_000_000_000 ? Math.floor(reset / 1000) : reset);
    });
  }
  if (id !== "codex" || message?.method !== "account/rateLimits/updated" || "id" in message) return [];
  const limits = record(record(message.params)?.rateLimits);
  // Codex may also push limits for model-specific buckets.
  if (!limits || (limits.limitId != null && limits.limitId !== "codex")) return [];
  return (["primary", "secondary"] as const).flatMap((kind) => {
    const window = record(limits[kind]);
    return usageWindow(kind, observedAt, window?.usedPercent, window?.windowDurationMins, window?.resetsAt);
  });
}

/** Observe stdout without retaining raw events or changing the byte stream delivered to the adapter. */
export function observeProviderUsage(id: string, onUsage: (windows: ProviderUsageWindow[]) => void) {
  if (!reportsProviderUsage(id)) return undefined;
  const tag = id === "claude" ? '"rate_limit_event"' : '"account/rateLimits/updated"';
  const decoder = new TextDecoder();
  let tail = "";
  let oversized = false;
  return (chunk: Uint8Array) => {
    const parts = decoder.decode(chunk, { stream: true }).split("\n");
    for (const part of parts.slice(0, -1)) {
      if (!oversized && tail.length + part.length <= MAX_LINE) {
        const line = tail + part;
        if (line.includes(tag)) {
          let frame: unknown;
          try { frame = JSON.parse(line); } catch { frame = undefined; }
          const windows = parseProviderUsage(id, frame, Date.now());
          if (windows.length) onUsage(windows);
        }
      }
      tail = "";
      oversized = false;
    }
    const last = parts.at(-1)!;
    oversized ||= tail.length + last.length > MAX_LINE;
    tail = oversized ? "" : tail + last;
  };
}

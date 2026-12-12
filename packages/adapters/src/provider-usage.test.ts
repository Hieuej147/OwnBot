import { expect, test, vi } from "vitest";
import { observeProviderUsage, parseProviderUsage } from "./provider-usage.ts";

const observedAt = 1_850_000_000_000;
const resetsAt = 1_850_003_600;

test("Claude unified windows convert fractions and keep only quota fields", () => {
  expect(parseProviderUsage("claude", { type: "rate_limit_event", rate_limit_info: {
    token: "private",
    unifiedWindows: { five_hour: { utilization: 0.88, resetsAt: resetsAt * 1000 }, seven_day: { utilization: 0.5 }, unknown: { utilization: 1 } },
  } }, observedAt)).toEqual([
    { kind: "primary", usedPercent: 88, durationMinutes: 300, resetsAt, observedAt },
    { kind: "secondary", usedPercent: 50, durationMinutes: 10_080, observedAt },
  ]);
});

test("Claude single-window events work with zero usage and ignore invalid utilization", () => {
  const sample = (utilization: unknown) => parseProviderUsage("claude", {
    type: "rate_limit_event", rate_limit_info: { rateLimitType: "seven_day", utilization },
  }, observedAt);
  expect(sample(0)).toEqual([{ kind: "secondary", usedPercent: 0, durationMinutes: 10_080, observedAt }]);
  expect(sample(2)[0]?.usedPercent).toBe(200);
  for (const invalid of [-1, Infinity, "0.4", null]) expect(sample(invalid)).toEqual([]);
});

test("Codex uses percentages from the account bucket and ignores model-specific limits", () => {
  const message = (limitId: string) => ({ method: "account/rateLimits/updated", params: { rateLimits: {
    limitId, primary: { usedPercent: 92, windowDurationMins: 300, resetsAt },
    secondary: { usedPercent: "5" }, credits: { balance: "private" },
  } } });
  expect(parseProviderUsage("codex", message("codex"), observedAt)).toEqual([
    { kind: "primary", usedPercent: 92, durationMinutes: 300, resetsAt, observedAt },
  ]);
  expect(parseProviderUsage("codex", message("codex-spark"), observedAt)).toEqual([]);
  expect(parseProviderUsage("codex", { ...message("codex"), id: 1 }, observedAt)).toEqual([]);
  expect(parseProviderUsage("codex", { method: "thread/tokenUsage/updated" }, observedAt)).toEqual([]);
});

test("the stdout observer accepts split frames and recovers from malformed and oversize lines", () => {
  const receive = vi.fn();
  const feed = observeProviderUsage("claude", receive)!;
  feed(Buffer.from("x".repeat(65_536)));
  feed(Buffer.from('x\n{"type":"rate_limit_event"}x\n{"type":"rate_li'));
  expect(receive).not.toHaveBeenCalled();
  feed(Buffer.from('mit_event","rate_limit_info":{"rateLimitType":"five_hour","utilization":0.25}}\r\n'));
  expect(receive).toHaveBeenCalledExactlyOnceWith([
    { kind: "primary", usedPercent: 25, durationMinutes: 300, observedAt: expect.any(Number) },
  ]);
  expect(observeProviderUsage("opencode", receive)).toBeUndefined();
});

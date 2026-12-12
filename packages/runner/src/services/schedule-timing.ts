// Adapted from Rakazo (packages/core/src/cron.ts), Apache-2.0. Modified by OwnBot contributors.
import { Cron, CronDate } from "croner";
import type { ScheduleTrigger, ScheduleTriggerInput } from "@ownbot/contracts";
import { env } from "../env.ts";

/** The configured floor between two wake-ups of one routine (ROUTINE_MIN_INTERVAL_MINUTES). */
export const ROUTINE_MIN_INTERVAL_MS = env.routines.minIntervalMinutes * 60_000;
const SCAN_START = new Date("2024-01-01T00:00:00Z");
const SCAN_COUNT = 600;
/** Occurrences sampled from a day before each daylight-saving transition. */
const TRANSITION_SCAN_COUNT = 300;
const DAY_MS = 86_400_000;
const sampleCache = new Map<string, number[]>();
const transitionCache = new Map<string, number[]>();

export class InvalidScheduleError extends Error {
  constructor(readonly reason: "invalid" | "too_frequent" = "invalid") {
    super("invalid_schedule");
    this.name = "InvalidScheduleError";
  }
}

function expressionOf(cron: string, timezone: string): Cron {
  try {
    if (cron.trim().split(/\s+/).length !== 5) throw new InvalidScheduleError();
    new Intl.DateTimeFormat("en", { timeZone: timezone });
    return new Cron(cron, { timezone, paused: true });
  } catch {
    throw new InvalidScheduleError();
  }
}

/**
 * Occurrences after `from`, one nextRun at a time: croner's nextRuns can step backwards across a
 * spring-forward gap (10.0.1, America/New_York 2026-03-08), a single step from the last one does not.
 */
function occurrences(expression: Cron, from: Date, count: number): number[] {
  const times: number[] = [];
  let at = from;
  for (let i = 0; i < count; i++) {
    const next = expression.nextRun(at);
    if (!next) break;
    if (next.getTime() <= at.getTime()) throw new InvalidScheduleError();
    times.push(next.getTime());
    at = next;
  }
  return times;
}

function offsetMinutes(timezone: string, at: number): number {
  const name = new Intl.DateTimeFormat("en-US", { timeZone: timezone, timeZoneName: "longOffset" }).formatToParts(at).find((part) => part.type === "timeZoneName")?.value ?? "GMT";
  const match = /GMT([+-])(\d{2}):(\d{2})/.exec(name);
  return match ? (match[1] === "-" ? -1 : 1) * (Number(match[2]) * 60 + Number(match[3])) : 0;
}

/** The instants the zone's UTC offset changes in the two years from the scan start, to the minute. */
function transitionsOf(timezone: string): number[] {
  let found = transitionCache.get(timezone);
  if (found) return found;
  found = [];
  for (let day = SCAN_START.getTime(); day < SCAN_START.getTime() + 731 * DAY_MS; day += DAY_MS) {
    if (offsetMinutes(timezone, day) === offsetMinutes(timezone, day + DAY_MS)) continue;
    let [low, high] = [day, day + DAY_MS];
    while (high - low > 60_000) {
      const middle = low + Math.floor((high - low) / 2);
      if (offsetMinutes(timezone, middle) === offsetMinutes(timezone, low)) low = middle;
      else high = middle;
    }
    found.push(high);
  }
  if (transitionCache.size >= 256) transitionCache.clear();
  transitionCache.set(timezone, found);
  return found;
}

/** A fixed sample of the expression's occurrences, which also crosses every DST transition. */
function sampleOf(cron: string, timezone: string): number[] {
  const key = `${timezone}\0${cron}`;
  let sample = sampleCache.get(key);
  if (sample) return sample;
  const expression = expressionOf(cron, timezone);
  sample = occurrences(expression, SCAN_START, SCAN_COUNT);
  for (const transition of transitionsOf(timezone)) sample.push(...occurrences(expression, new Date(transition - DAY_MS), TRANSITION_SCAN_COUNT));
  sample = [...new Set(sample)].sort((a, b) => a - b);
  if (sampleCache.size >= 256) sampleCache.clear();
  sampleCache.set(key, sample);
  return sample;
}

function assertSpaced(times: number[], minIntervalMs: number): void {
  for (let i = 1; i < times.length; i++) {
    const gap = times[i]! - times[i - 1]!;
    if (gap > 0 && gap < minIntervalMs) throw new InvalidScheduleError("too_frequent");
  }
}

/** The next occurrence after `after`; InvalidScheduleError only when the expression cannot run. */
export function nextScheduleRun(cron: string, timezone: string, after: Date): Date {
  const next = expressionOf(cron, timezone).nextRun(after);
  if (!next) throw new InvalidScheduleError();
  return next;
}

/**
 * Validates a routine's triggers when it is created or changed, and resolves relative delays once,
 * so a queued or edited routine keeps its original due time. The floor is checked over a fixed
 * sample of each expression that crosses its zone's DST transitions, and between all triggers.
 */
export function resolveScheduleTriggers(input: ScheduleTriggerInput[], now: Date, minIntervalMs = ROUTINE_MIN_INTERVAL_MS): ScheduleTrigger[] {
  const crons = input.filter((trigger) => trigger.type === "cron");
  if ((crons.length > 0 && crons.length !== input.length) || (crons.length === 0 && input.length > 1) || new Set(crons.map((trigger) => trigger.timezone)).size > 1) throw new InvalidScheduleError();
  const triggers = input.map((trigger): ScheduleTrigger => {
    if (trigger.type === "cron") { nextScheduleRun(trigger.cron, trigger.timezone, now); return trigger; }
    const date = trigger.type === "delay" ? new Date(now.getTime() + trigger.delaySeconds * 1000) : new Date(trigger.runAt);
    if (!Number.isFinite(date.getTime()) || date.getTime() <= now.getTime()) throw new InvalidScheduleError();
    return { type: "once", runAt: date.toISOString() };
  });
  const times: number[] = [];
  const cronTriggers = triggers.filter((trigger) => trigger.type === "cron");
  for (const trigger of cronTriggers) {
    const sample = sampleOf(trigger.cron, trigger.timezone);
    if (sample.length < 2) throw new InvalidScheduleError();
    assertSpaced(sample, minIntervalMs);
    times.push(...sample);
  }
  for (const trigger of triggers) {
    if (trigger.type !== "once") continue;
    const date = new Date(trigger.runAt);
    times.push(date.getTime());
    for (const cron of cronTriggers) {
      const expression = expressionOf(cron.cron, cron.timezone);
      const previous = expression.previousRuns(1, date)[0];
      const next = expression.nextRun(date);
      if (previous) times.push(previous.getTime());
      if (next) times.push(next.getTime());
    }
  }
  assertSpaced(times.sort((a, b) => a - b), minIntervalMs);
  nextRoutineRun("", "", now, triggers);
  return triggers;
}

/**
 * The routine's next wake-up after `after`, over all its triggers (the legacy cron when it has none).
 * It applies no floor: firing never re-validates a stored routine (the worker skips an occurrence
 * that comes too soon instead), so a DST quirk or a raised floor never disables one.
 */
export function firstScheduleBoundary(now: Date, startAt: string | undefined, triggers: ScheduleTrigger[] | null): Date {
  if (!startAt) return now;
  const start = Date.parse(startAt);
  if (!Number.isFinite(start) || start < now.getTime() || !triggers?.length || triggers.some((t) => t.type !== "cron")) throw new InvalidScheduleError();
  return new Date(start - 1);
}

/** A single uneven step keeps its phase across field boundaries and worker downtime. */
function unevenOccurrence(cron: string, timezone: string, anchor: Date, after: Date): Date | undefined {
  const fields = cron.trim().split(/\s+/);
  const unit = fields.slice(1).join(" ") === "* * * *" ? 0
    : fields[0] === "0" && fields.slice(2).join(" ") === "* * *" ? 1
    : fields[0] === "0" && fields[1] === "0" && fields.slice(3).join(" ") === "* *" ? 2 : -1;
  const step = Number(/^\*\/(\d+)$/.exec(fields[unit] ?? "")?.[1]);
  if (!step || (unit === 0 && (step > 59 || 60 % step === 0)) || (unit === 1 && (step > 23 || 24 % step === 0)) || (unit === 2 && (step === 1 || step > 31))) return undefined;
  if (unit < 2) {
    const gap = step * (unit === 0 ? 60_000 : 3_600_000);
    return new Date(anchor.getTime() + (1 + Math.floor((after.getTime() - anchor.getTime()) / gap)) * gap);
  }
  const local = new CronDate(anchor, timezone);
  const current = new CronDate(after, timezone);
  const day = Date.UTC(local.year, local.month, local.day);
  let count = Math.max(1, Math.floor((Date.UTC(current.year, current.month, current.day) - day) / (step * DAY_MS)));
  while (true) {
    const target = new Date(day + count++ * step * DAY_MS);
    const date = new CronDate(local, timezone);
    date.year = target.getUTCFullYear();
    date.month = target.getUTCMonth();
    date.day = target.getUTCDate();
    const next = date.getDate();
    if (next > after) return next;
  }
}

export function nextRoutineRun(cron: string, timezone: string, after: Date, triggers: ScheduleTrigger[] | null, anchor?: Date): Date | null {
  const entries = triggers ?? [{ type: "cron" as const, cron, timezone }];
  const candidates = entries.flatMap((trigger) => {
    if (anchor && entries.length === 1 && trigger.type === "cron") {
      const next = unevenOccurrence(trigger.cron, trigger.timezone, anchor, after);
      if (next) return [next];
    }
    if (trigger.type === "cron") return [nextScheduleRun(trigger.cron, trigger.timezone, after)];
    const date = new Date(trigger.runAt);
    return date.getTime() > after.getTime() ? [date] : [];
  });
  return candidates.length ? new Date(Math.min(...candidates.map((date) => date.getTime()))) : null;
}

/**
 * Schedule presets for the routine editor, after rakazo core/cron.ts (cronFromPreset/presetFromCron):
 * the editor offers friendly choices and keeps any other expression as Advanced, unchanged.
 * Times are 24-hour "HH:MM" (an <input type="time"> value).
 */
export const PRESET_FREQS = ["Every hour", "Every day", "Weekdays", "Every week", "Every month", "Interval", "Advanced"] as const;
export type PresetFreq = typeof PRESET_FREQS[number];
export type IntervalUnit = "minutes" | "hours" | "days";
export interface CronPreset { freq: PresetFreq; time: string; weekday: number; n: number; unit: IntervalUnit; cron: string }

export const WEEKDAY_NAMES = ["Sunday", "Monday", "Tuesday", "Wednesday", "Thursday", "Friday", "Saturday"] as const;

export function defaultPreset(freq: PresetFreq = "Every day"): CronPreset {
  return { freq, time: "09:00", weekday: 1, n: freq === "Interval" ? 30 : 1, unit: "minutes", cron: freq === "Advanced" ? "0 9 * * *" : "" };
}

function clock(time: string): { hour: number; minute: number } {
  const match = /^(\d{1,2}):(\d{2})$/.exec(time.trim());
  const hour = match ? Number(match[1]) : 9;
  const minute = match ? Number(match[2]) : 0;
  return hour <= 23 && minute <= 59 ? { hour, minute } : { hour: 9, minute: 0 };
}

export function cronFromPreset(preset: CronPreset): string {
  if (preset.freq === "Advanced") return preset.cron.trim();
  if (preset.freq === "Every hour") return "0 * * * *";
  if (preset.freq === "Interval") {
    const n = Number.isInteger(preset.n) && preset.n > 0 ? preset.n : 30;
    return preset.unit === "days" ? `0 0 */${n} * *` : preset.unit === "hours" ? `0 */${n} * * *` : `*/${n} * * * *`;
  }
  const { hour, minute } = clock(preset.time);
  if (preset.freq === "Weekdays") return `${minute} ${hour} * * 1-5`;
  if (preset.freq === "Every week") return `${minute} ${hour} * * ${preset.weekday}`;
  if (preset.freq === "Every month") return `${minute} ${hour} 1 * *`;
  return `${minute} ${hour} * * *`;
}

const step = (field: string) => { const match = /^\*\/(\d+)$/.exec(field); return match ? Number(match[1]) : undefined; };
const pad = (value: string) => value.padStart(2, "0");

export function presetFromCron(cron: string): CronPreset {
  const trimmed = cron.trim();
  const advanced = { ...defaultPreset("Advanced"), cron: trimmed };
  const parts = trimmed.split(/\s+/);
  if (parts.length !== 5) return advanced;
  const [minute, hour, day, month, weekday] = parts as [string, string, string, string, string];
  if (month !== "*") return advanced;
  if (minute === "0" && hour === "*" && day === "*" && weekday === "*") return defaultPreset("Every hour");
  const interval = (n: number | undefined, unit: IntervalUnit) => n ? { ...defaultPreset("Interval"), n, unit } : undefined;
  if (hour === "*" && day === "*" && weekday === "*") return interval(step(minute), "minutes") ?? advanced;
  if (minute === "0" && day === "*" && weekday === "*" && step(hour)) return interval(step(hour), "hours")!;
  if (minute === "0" && hour === "0" && weekday === "*" && step(day)) return interval(step(day), "days")!;
  if (!/^\d{1,2}$/.test(minute) || !/^\d{1,2}$/.test(hour) || Number(minute) > 59 || Number(hour) > 23) return advanced;
  const time = `${pad(hour)}:${pad(minute)}`;
  if (day === "*" && weekday === "*") return { ...defaultPreset("Every day"), time };
  if (day === "*" && weekday === "1-5") return { ...defaultPreset("Weekdays"), time };
  if (day === "*" && /^[0-7]$/.test(weekday)) return { ...defaultPreset("Every week"), time, weekday: Number(weekday) % 7 };
  if (day === "1" && weekday === "*") return { ...defaultPreset("Every month"), time };
  return advanced;
}

export function describePreset(preset: CronPreset): string {
  if (preset.freq === "Every hour") return "Every hour";
  if (preset.freq === "Interval") return `Every ${preset.n} ${preset.n === 1 ? preset.unit.slice(0, -1) : preset.unit}`;
  if (preset.freq === "Advanced") return `Cron ${preset.cron}`;
  if (preset.freq === "Weekdays") return `Weekdays at ${preset.time}`;
  if (preset.freq === "Every week") return `Every ${WEEKDAY_NAMES[preset.weekday]} at ${preset.time}`;
  if (preset.freq === "Every month") return `Monthly on the 1st at ${preset.time}`;
  return `Every day at ${preset.time}`;
}

/** The viewer's timezone, for new routines (rakazo shows the zone beside "When to run"). */
export function localTimezone(): string {
  try { return Intl.DateTimeFormat().resolvedOptions().timeZone || "UTC"; } catch { return "UTC"; }
}

const SECOND = 1_000;
const MINUTE = 60 * SECOND;
const HOUR = 60 * MINUTE;
const DAY = 24 * HOUR;

/**
 * A short age for the inbox: "now", "5m", "3h", "2d", then the date ("Oct 3", with the year when
 * it is not this year's). An unparseable timestamp gives "".
 */
export function formatRelativeTime(timestamp: string, now: number = Date.now(), locale?: string): string {
  const then = Date.parse(timestamp);
  if (Number.isNaN(then)) return "";
  // A clock a little ahead of the server's can put a message slightly in the future.
  const age = Math.max(0, now - then);
  if (age < MINUTE) return "now";
  if (age < HOUR) return `${Math.floor(age / MINUTE)}m`;
  if (age < DAY) return `${Math.floor(age / HOUR)}h`;
  if (age < 7 * DAY) return `${Math.floor(age / DAY)}d`;
  const sameYear = new Date(then).getFullYear() === new Date(now).getFullYear();
  return new Intl.DateTimeFormat(locale, {
    month: "short",
    day: "numeric",
    ...(sameYear ? {} : { year: "numeric" }),
  }).format(then);
}

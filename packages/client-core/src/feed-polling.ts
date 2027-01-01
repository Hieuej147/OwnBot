export const FEED_STALE_MS = 5 * 60_000;

export function fallbackInterval(feedReady: false, sample?: number): number;
export function fallbackInterval(feedReady: boolean, sample?: number): number | false;
export function fallbackInterval(feedReady: boolean, sample = Math.random()): number | false {
  return feedReady ? false : Math.round(60_000 * (0.75 + sample * 0.5));
}

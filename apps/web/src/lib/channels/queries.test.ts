import { describe, expect, test } from "vitest";
import { channelTaskRefetchInterval, TASK_FALLBACK_POLL_MS, TASK_POLL_MS } from "./queries";

describe("channelTaskRefetchInterval", () => {
  test("an open task relies on live changes and keeps only a slow fallback read", () => {
    expect(channelTaskRefetchInterval("admitted", true)).toBe(TASK_FALLBACK_POLL_MS);
    expect(TASK_FALLBACK_POLL_MS).toBeGreaterThanOrEqual(60_000);
  });

  test("an open task is read on the short interval while live changes are unavailable", () => {
    expect(channelTaskRefetchInterval("queued", false)).toBe(TASK_POLL_MS);
  });

  test("an ended or unknown task is not read again", () => {
    expect(channelTaskRefetchInterval("completed", true)).toBe(false);
    expect(channelTaskRefetchInterval("completed", false)).toBe(false);
    expect(channelTaskRefetchInterval(undefined, false)).toBe(false);
  });
});

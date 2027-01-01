import type { BotRunActivity } from "@ownbot/contracts";
import { expect, test } from "vitest";
import { recentBotActivity } from "./recent-bot-activity.js";

test("a failure expires one minute after its server timestamp even when received later", () => {
  const failed = Date.parse("2026-12-22T12:00:00Z");
  const activity: BotRunActivity = { running: null, lastFailure: "rate-limit", chats: [{
    threadId: "chat", runId: "run", run: null, waiting: false, failure: "rate-limit",
    failedAt: new Date(failed).toISOString(), completedAt: null,
  }] };
  const before = recentBotActivity([{ activity }], failed + 45_000, new Map(), failed + 59_999);
  expect(before.roster?.[0]?.activity).toBe(activity);
  expect(before.next).toBe(failed + 60_000);
  const after = recentBotActivity([{ activity }], failed + 59_999, before.failures, failed + 60_000);
  expect(after.roster?.[0]?.activity).toMatchObject({ lastFailure: null, chats: [{ failure: null }] });
  expect(after.next).toBe(Infinity);
});

test("a failure time ahead of this device clock counts from receipt", () => {
  const received = Date.parse("2026-12-22T12:00:00Z");
  const activity: BotRunActivity = { running: null, lastFailure: "rate-limit", chats: [{
    threadId: "chat", runId: "run", run: null, waiting: false, failure: "rate-limit",
    failedAt: new Date(received + 5 * 60_000).toISOString(), completedAt: null,
  }] };
  const shown = recentBotActivity([{ activity }], received, new Map(), received + 1_000);
  expect(shown.next).toBe(received + 60_000);
  const gone = recentBotActivity([{ activity }], received, shown.failures, received + 60_000);
  expect(gone.roster?.[0]?.activity).toMatchObject({ chats: [{ failure: null }] });
});

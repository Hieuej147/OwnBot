import { afterEach, expect, test, vi } from "vitest";
import type { GuardedFetch } from "@ownbot/adapters";
import { claimMobilePush, mobilePushReceiptTargets, settleMobilePush, settleMobilePushReceipts, type Db } from "@ownbot/db";
import { createMobilePushJobs } from "./mobile-push.ts";

vi.mock("@ownbot/db", () => ({
  claimMobilePush: vi.fn(),
  mobilePushEnabled: (env: NodeJS.ProcessEnv) => env.OWNBOT_MOBILE_PUSH_ENABLED === "true",
  mobilePushReceiptTargets: vi.fn(), settleMobilePush: vi.fn(), settleMobilePushReceipts: vi.fn(),
}));

const db = {} as Db;
const scope = { userId: "user", eventId: "event" };
const receipt = { userId: scope.userId, key: "key", revision: 1 };
const enabled = { OWNBOT_MOBILE_PUSH_ENABLED: "true" };
const batch = {
  threadId: "11111111-1111-4111-8111-111111111111", kind: "waiting" as const, batchId: "22222222-2222-4222-8222-222222222222" as const,
  targets: [{ id: "delivery", tokenId: "registration", token: "ExponentPushToken[fixture]" }],
  failed: false, receipt: { ...receipt, revision: 2 },
};

afterEach(() => vi.resetAllMocks());

test("off by default retires jobs without calling Expo", async () => {
  const sender = vi.fn();
  const jobs = createMobilePushJobs(db, {}, sender);
  await jobs["push.send"](scope, receipt);
  await jobs["push.receipt"]({ userId: scope.userId, batchId: batch.batchId }, receipt);
  expect(claimMobilePush).toHaveBeenCalledWith(db, scope, receipt, false);
  expect(mobilePushReceiptTargets).not.toHaveBeenCalled();
  expect(sender).not.toHaveBeenCalled();
});

test("sends only generic alert text and the thread ID to the fixed relay", async () => {
  vi.mocked(claimMobilePush).mockResolvedValue(batch);
  const sender = vi.fn<GuardedFetch>(async (url, init) => {
    expect(url).toBe("https://exp.host/--/api/v2/push/send");
    expect(init?.redirect).toBe("error");
    const payload = JSON.parse(String(init?.body)) as Array<Record<string, unknown>>;
    const { to, ...alert } = payload[0]!;
    expect(to === batch.targets[0]!.token).toBe(true);
    expect(alert).toEqual({ body: "A bot needs your answer", data: { threadId: batch.threadId }, channelId: "ownbot", categoryId: "registration", priority: "high", ttl: 3600 });
    return Response.json({ data: [{ status: "ok", id: "ticket" }] });
  });
  await createMobilePushJobs(db, enabled, sender)["push.send"](scope, receipt);
  expect(settleMobilePush).toHaveBeenCalledWith(db, { ...scope, batchId: batch.batchId }, batch.receipt, [{ id: "delivery", result: { ticketId: "ticket" } }]);
});

test.each([
  ["reply", false, "A bot replied"],
  ["reply", true, "A bot could not finish its reply"],
  ["routine", false, "A bot routine finished"],
  ["routine", true, "A bot routine failed"],
] as const)("announces a %s with failed=%s as %s", async (kind, failed, body) => {
  vi.mocked(claimMobilePush).mockResolvedValue({ ...batch, kind, failed });
  const sender = vi.fn<GuardedFetch>(async () => Response.json({ data: [{ status: "ok", id: "ticket" }] }));
  await createMobilePushJobs(db, enabled, sender)["push.send"](scope, receipt);
  expect(JSON.parse(String(sender.mock.calls[0]![1]?.body))).toMatchObject([{ body }]);
});

test.each([
  [429, undefined, "retry"],
  [200, { status: "error", details: { error: "MessageRateExceeded" } }, "retry"],
  [200, { status: "error", details: { error: "DeviceNotRegistered" } }, "invalid"],
  [503, undefined, "done"],
] as const)("maps the Expo send result for status %d to %s", async (status, ticket, result) => {
  vi.mocked(claimMobilePush).mockResolvedValue(batch);
  const sender = vi.fn(async () => Response.json({ data: [ticket] }, { status }));
  await createMobilePushJobs(db, enabled, sender)["push.send"](scope, receipt);
  expect(settleMobilePush).toHaveBeenCalledWith(db, { ...scope, batchId: batch.batchId }, batch.receipt, [{ id: "delivery", result }]);
});

test("looks up receipts and distinguishes invalid devices from receipts still pending", async () => {
  vi.mocked(mobilePushReceiptTargets).mockResolvedValue([{ id: "one", ticketId: "first" }, { id: "two", ticketId: "second" }]);
  const sender = vi.fn<GuardedFetch>(async (url, init) => {
    expect(url).toBe("https://exp.host/--/api/v2/push/getReceipts");
    expect(JSON.parse(String(init?.body))).toEqual({ ids: ["first", "second"] });
    return Response.json({ data: { first: { status: "error", details: { error: "DeviceNotRegistered" } } } });
  });
  const receiptScope = { userId: scope.userId, batchId: batch.batchId };
  await createMobilePushJobs(db, enabled, sender)["push.receipt"](receiptScope, receipt);
  expect(settleMobilePushReceipts).toHaveBeenCalledWith(db, receiptScope, receipt, [{ id: "one", result: "invalid" }, { id: "two", result: "retry" }]);
});

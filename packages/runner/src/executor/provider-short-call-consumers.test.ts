import type { JobReceipt } from "@ownbot/contracts";
import type { Db } from "@ownbot/db";
import { beforeEach, expect, test, vi } from "vitest";
import { createThreadTitler } from "./thread-title.ts";
import { routeChannelSend } from "../services/channel-routing.ts";

const queries = vi.hoisted(() => ({
  getThreadForUser: vi.fn(),
  loadMessages: vi.fn(),
  setGeneratedTitle: vi.fn(),
  insertUsageRecord: vi.fn(),
  loadChannelRouting: vi.fn(),
  ensureChannelExecutionThread: vi.fn(),
  applyChannelRouting: vi.fn(),
  isCurrentBackgroundJob: vi.fn(),
  hasActorAccess: vi.fn(async () => true),
}));
vi.mock("@ownbot/db", () => queries);
vi.mock("@ownbot/core", () => ({ toAgUiMessage: (message: unknown) => message }));

const db = {} as Db;
const job = { userId: "owner", botId: "lead", threadId: "thread", runId: "run", modelId: "model" };
const scope = { userId: job.userId, sendId: "send" };
const receipt = {} as JobReceipt;
const group = {
  sendId: scope.sendId,
  channel: { id: "channel", name: "Planning", instructions: "" },
  lead: { botId: job.botId, modelId: job.modelId, provider: "pi" },
  members: [{ botId: "member", name: "Member", description: "" }],
  recent: [], openTasks: [],
  request: { id: "request", text: "Plan the trip" },
};

beforeEach(() => {
  vi.resetAllMocks();
  queries.getThreadForUser.mockResolvedValue({ archivedAt: null, titleSource: "first_message" });
  queries.loadMessages.mockResolvedValue([{ role: "user", content: "Plan the trip" }, { role: "assistant", content: "Let's go." }]);
  queries.setGeneratedTitle.mockResolvedValue(true);
  queries.loadChannelRouting.mockResolvedValue(group);
  queries.ensureChannelExecutionThread.mockResolvedValue({ id: job.threadId });
  queries.isCurrentBackgroundJob.mockResolvedValue(true);
});

test("the title asks the bot provider and saves the cleaned result", async () => {
  const shortCall = vi.fn(async () => '"Trip plans."');
  await createThreadTitler({ db, shortCall, enabled: true })({ ...job, provider: "codex" });
  expect(shortCall).toHaveBeenCalledExactlyOnceWith(expect.objectContaining({
    ...job, provider: "codex", user: JSON.stringify({ user: "Plan the trip", assistant: "Let's go." }),
  }));
  expect(queries.setGeneratedTitle).toHaveBeenCalledExactlyOnceWith(db, { userId: job.userId, threadId: job.threadId, title: "Trip plans" });
});

test("a missing provider or a failed short call keeps the first-message title", async () => {
  const shortCall = vi.fn(async () => { throw new Error("Offline"); });
  const title = createThreadTitler({ db, shortCall, enabled: true });
  await title({ ...job, provider: null });
  expect(shortCall).not.toHaveBeenCalled();
  await title({ ...job, provider: "codex" });
  expect(shortCall).toHaveBeenCalledOnce();
  expect(queries.setGeneratedTitle).not.toHaveBeenCalled();
});

test("group routing asks the lead's provider and applies its member choice", async () => {
  const shortCall = vi.fn(async () => '{"route":"members","botIds":["member"]}');
  await routeChannelSend({ db, shortCall }, scope, receipt);
  expect(shortCall).toHaveBeenCalledExactlyOnceWith(expect.objectContaining({
    userId: job.userId, botId: job.botId, threadId: job.threadId, runId: scope.sendId, modelId: job.modelId, provider: "pi",
  }));
  expect(queries.applyChannelRouting).toHaveBeenCalledExactlyOnceWith(db, scope, receipt, { botIds: ["member"] });
});

test("an unconfigured lead or a failed routing call uses the existing lead fallback", async () => {
  const shortCall = vi.fn(async () => { throw new Error("Offline"); });
  queries.loadChannelRouting.mockResolvedValueOnce({ ...group, lead: { ...group.lead, provider: null } });
  await routeChannelSend({ db, shortCall }, scope, receipt);
  expect(shortCall).not.toHaveBeenCalled();
  await routeChannelSend({ db, shortCall }, scope, receipt);
  expect(shortCall).toHaveBeenCalledOnce();
  expect(queries.applyChannelRouting.mock.calls).toEqual([[db, scope, receipt, "failed"], [db, scope, receipt, "failed"]]);
});

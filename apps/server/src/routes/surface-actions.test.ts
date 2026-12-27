import { A2UI_CATALOG, A2uiActionResponseSchema, type A2uiSurface } from "@ownbot/contracts";
import {
  ThreadBusyError, getAccessibleBot, getRunForThreadUser, getThreadForUser, getThreadSurface, insertAuditEvent,
  isChannelExecutionThread, lockThreadForWrite, type Db, type DbTransaction,
} from "@ownbot/db";
import { admitRun } from "@ownbot/runner/executor/admit-run.ts";
import { RunRefusedError } from "@ownbot/runner/executor/run-errors.ts";
import { Hono } from "hono";
import { beforeEach, expect, test, vi } from "vitest";
import { mapHttpError } from "../http/errors.ts";
import { createThreadService } from "../services/threads.ts";
import { threadRoutes } from "./threads.ts";

vi.mock("@ownbot/db", async (load) => ({ ...await load<typeof import("@ownbot/db")>(),
  getAccessibleBot: vi.fn(), getRunForThreadUser: vi.fn(), getThreadForUser: vi.fn(), getThreadSurface: vi.fn(),
  insertAuditEvent: vi.fn(), isChannelExecutionThread: vi.fn(), lockThreadForWrite: vi.fn(),
}));
vi.mock("@ownbot/runner/executor/admit-run.ts", () => ({ admitRun: vi.fn(), wakeCommittedInteractiveRun: vi.fn() }));

const owner = crypto.randomUUID();
const threadId = crypto.randomUUID();
const surfaceId = crypto.randomUUID();
const anchorMessageId = crypto.randomUUID();
const botId = crypto.randomUUID();
const surface: A2uiSurface = {
  surfaceId, anchorMessageId, toolCallId: crypto.randomUUID(), catalogId: A2UI_CATALOG, catalogRevision: 1,
  schemaVersion: "0.9.1", revision: 2, botName: "Atlas", summary: "Choose a topic.",
  a2ui_operations: [
    { version: "v0.9", createSurface: { surfaceId, catalogId: A2UI_CATALOG } },
    { version: "v0.9", updateComponents: { surfaceId, components: [
      { id: "root", component: "Column", children: ["topic", "send"] },
      { id: "topic", component: "TextField", label: "Topic", value: { path: "/topic" } },
      { id: "send", component: "Button", child: "label", action: { event: { name: "choose_topic", context: {
        topic: { path: "/topic" }, category: { path: "/category" },
      } } } },
      { id: "label", component: "Text", text: "Choose topic" },
    ] } },
    { version: "v0.9", updateDataModel: { surfaceId, path: "/", value: { topic: "", category: "Reading", extra: "Keep local" } } },
  ],
};
const click = { componentId: "send", actionId: "choose_topic", revision: 2, values: { topic: "Art history" }, idempotencyKey: crypto.randomUUID() };

function fixture() {
  const tx = {} as DbTransaction;
  let tail = Promise.resolve();
  const db = { transaction: (work: (tx: DbTransaction) => Promise<unknown>) => {
    const result = tail.then(() => work(tx));
    tail = result.then(() => {}, () => {});
    return result;
  } } as unknown as Db;
  const app = new Hono();
  app.use("*", async (c, next) => { c.set("actorId", c.req.header("authorization") ?? ""); await next(); });
  app.onError((error, c) => {
    const mapped = mapHttpError(error);
    if (mapped?.kind !== "json") throw error;
    return c.json(mapped.body, mapped.status);
  });
  const runRequests = {} as Parameters<typeof createThreadService>[0]["runRequests"];
  app.route("/api/threads", threadRoutes(createThreadService({ db, runRequests, artifacts: { page: vi.fn() } })));
  const post = (body: unknown = click, options?: { user?: string; thread?: string; surface?: string }) => app.request(
    `/api/threads/${options?.thread ?? threadId}/surfaces/${options?.surface ?? surfaceId}/actions`, {
      method: "POST", headers: { authorization: options?.user ?? owner, "content-type": "application/json" }, body: JSON.stringify(body),
    },
  );
  return { post, tx };
}

beforeEach(() => {
  vi.resetAllMocks();
  vi.mocked(getThreadForUser).mockImplementation(async (_db, scope) => scope.userId === owner && scope.threadId === threadId
    ? { id: threadId, botId, archivedAt: null } as Awaited<ReturnType<typeof getThreadForUser>> : undefined);
  vi.mocked(getAccessibleBot).mockResolvedValue({ id: botId, archivedAt: null } as Awaited<ReturnType<typeof getAccessibleBot>>);
  vi.mocked(getThreadSurface).mockImplementation(async (_db, scope) => scope.surfaceId === surfaceId ? { anchorMessageId, surface, currentContext: true } : undefined);
  vi.mocked(isChannelExecutionThread).mockResolvedValue(false);
});

test("masks foreign, missing, and malformed action resources before inspecting the body", async () => {
  const { post } = fixture();
  for (const options of [{ user: crypto.randomUUID() }, { thread: crypto.randomUUID() },
    { surface: crypto.randomUUID() }, { thread: "invalid" }, { surface: "invalid" }]) {
    const response = await post({}, options);
    expect(response.status).toBe(404);
    expect(await response.json()).toEqual({ error: "not_found" });
  }
  expect(admitRun).not.toHaveBeenCalled();
});

test("rejects stale revisions and cleared surfaces under the thread lock", async () => {
  const { post, tx } = fixture();
  const response = await post({ ...click, revision: 1 });
  expect(response.status).toBe(409);
  expect(await response.json()).toEqual({ error: "stale_surface" });
  expect(lockThreadForWrite).toHaveBeenCalledWith(tx, { userId: owner, threadId, surfaceId });
  vi.mocked(getThreadSurface).mockResolvedValue({ anchorMessageId, surface, currentContext: false });
  expect((await post()).status).toBe(409);
  expect(admitRun).not.toHaveBeenCalled();
});

test("refuses actions at the current revision of a closed surface", async () => {
  vi.mocked(getThreadSurface).mockResolvedValue({ anchorMessageId, currentContext: true, surface: {
    ...surface, revision: 3, closed: true, a2ui_operations: [{ version: "v0.9", deleteSurface: { surfaceId } }],
  } });
  const { post } = fixture();
  const response = await post({ ...click, revision: 3 });
  expect(response.status).toBe(409);
  expect(await response.json()).toEqual({ error: "stale_surface" });
  expect(admitRun).not.toHaveBeenCalled();
  expect(insertAuditEvent).not.toHaveBeenCalled();
});

test("concurrent matching clicks share one run, one structured user turn, and one audit row", async () => {
  const { post, tx } = fixture();
  vi.mocked(admitRun).mockImplementation(async (_db, { runId }, options) => {
    vi.mocked(getRunForThreadUser).mockImplementation(async (_tx, scope) => scope.runId === runId
      ? { id: runId, executionIntent: { surfaceActionFingerprint: options?.surfaceActionFingerprint } } as Awaited<ReturnType<typeof getRunForThreadUser>> : undefined);
    return false;
  });
  const clicks = await Promise.all([post(), post()]);
  expect(clicks.map(({ status }) => status)).toEqual([202, 202]);
  const [first, second] = await Promise.all(clicks.map(async (response) => A2uiActionResponseSchema.parse(await response.json())));
  expect(first).toEqual(second);
  const [, admitted] = vi.mocked(admitRun).mock.calls[0]!;
  expect(admitRun).toHaveBeenCalledExactlyOnceWith(tx, expect.objectContaining({ actorId: owner, runId: first!.runId, webChat: true }),
    { interactive: true, surfaceActionFingerprint: expect.stringMatching(/^[a-f0-9]{64}$/) });
  expect(admitted.userMessages.map(({ text }) => JSON.parse(text))).toEqual([{
    type: "a2ui_action", surfaceId, revision: 2, componentId: "send", action: "choose_topic", label: "Choose topic",
    context: { topic: "Art history", category: "Reading" },
  }]);
  expect(insertAuditEvent).toHaveBeenCalledExactlyOnceWith(tx, expect.objectContaining({ userId: owner, threadId, runId: first!.runId,
    target: { surfaceId, surfaceRevision: "2", surfaceAction: "choose_topic", outcome: "admitted" },
  }));
  const conflict = await post({ ...click, values: { topic: "Poetry" } });
  expect(conflict.status).toBe(409);
  expect(await conflict.json()).toEqual({ error: "idempotency_conflict" });
});

test("maps action validation and the ordinary admission refusals without recording a click", async () => {
  const { post } = fixture();
  for (const [body, error] of [[{ ...click, actionId: "forged" }, "unknown_action"],
    [{ ...click, values: { category: "Override" } }, "invalid_action_values"]] as const) {
    const response = await post(body);
    expect(response.status).toBe(400);
    expect(await response.json()).toEqual({ error });
  }
  expect(admitRun).not.toHaveBeenCalled();
  for (const error of [new ThreadBusyError(threadId), new RunRefusedError("interrupt_pending")]) {
    vi.mocked(admitRun).mockRejectedValueOnce(error);
    const response = await post();
    expect(response.status).toBe(409);
    expect(await response.json()).toEqual({ error: error instanceof ThreadBusyError ? "thread_busy" : "interrupt_pending" });
  }
  expect(insertAuditEvent).not.toHaveBeenCalled();
});

test("admits a validated remote surface action separately from user message text", async () => {
  vi.mocked(getAccessibleBot).mockResolvedValue({ id: botId, archivedAt: null, runtimeKind: "agui_remote" } as Awaited<ReturnType<typeof getAccessibleBot>>);
  vi.mocked(getThreadSurface).mockResolvedValue({ anchorMessageId, surface, currentContext: true, remoteSurfaceWireId: "agent-form" });
  const { post } = fixture();
  expect((await post({ ...click, forwardedProps: { a2uiAction: { userAction: { name: "forged" } } } })).status).toBe(400);
  expect(admitRun).not.toHaveBeenCalled();
  expect((await post()).status).toBe(202);
  expect(vi.mocked(admitRun).mock.calls[0]?.[1]).toMatchObject({ surfaceAction: {
    surfaceId: "agent-form", sourceComponentId: "send", name: "choose_topic", timestamp: expect.any(String),
    context: { topic: "Art history", category: "Reading" },
  } });
});

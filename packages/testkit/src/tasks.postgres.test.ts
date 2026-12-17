import { and, asc, eq } from "drizzle-orm";
import { migrate } from "drizzle-orm/postgres-js/migrator";
import { afterAll, afterEach, beforeAll, beforeEach, describe, expect, onTestFinished, test, vi } from "vitest";
import {
  ChangeNotificationSchema, RoutineRunNowResponseSchema, ScheduleResponseSchema, TaskDetailSchema, TaskListSchema,
  backgroundJobKey, type BackgroundJob,
} from "@ownbot/contracts";
import {
  CHANGE_CHANNEL, archiveThread, claimMobilePush, createBot, deleteThread, events, hostDeviceKeys,
  jobOutbox, listThreadsForUser, mobilePushEvents, registerMobilePush, runs,
} from "@ownbot/db";
import { createScratchDatabase, migrationsFolder, type ScratchDatabase } from "@ownbot/db/migration-test-db";
import { framesOf } from "@ownbot/runner/executor/internal-runtime.ts";
import { RunRegistry } from "@ownbot/runner/executor/run-registry.ts";
import { createRunWorker } from "@ownbot/runner/services/run-worker.ts";
import { createApp } from "@ownbot/server";
import { scriptTurns, type ScriptedStep } from "../fixtures/scripted-turns.ts";
import { asUser, seedActor } from "./harness.ts";

describe.skipIf(process.env.VERIFY_DATABASE !== "1")("personal tasks", () => {
  let scratch: ScratchDatabase;
  beforeAll(async () => {
    scratch = await createScratchDatabase();
    await migrate(scratch.handle.db, { migrationsFolder });
  });
  afterAll(async () => { await scratch?.drop(); });
  beforeEach(() => { vi.stubEnv("TOOL_POLICY_MODE", "always_allow"); });
  afterEach(() => { vi.unstubAllEnvs(); });

  async function setup(steps: ScriptedStep[] = []) {
    const { db } = scratch.handle;
    const userId = await seedActor(db);
    const bot = await createBot(db, { userId, name: "Writer" });
    const emulator = scriptTurns(steps);
    onTestFinished(() => emulator.stop());
    const handlers = createRunWorker({
      db, runtime: framesOf(emulator.runtime({ model: "emulator" })), runs: new RunRegistry({ db }),
      host: { async start() {}, async stop() {}, completion: Promise.resolve() },
    }).handlers;
    const app = createApp({ db, durable: true });
    const call = (method: string, path: string, body?: unknown, actor = userId) =>
      app.request(path, { method, headers: { ...asUser(actor), "content-type": "application/json" },
        ...(body === undefined ? {} : { body: JSON.stringify(body) }) });
    const detail = async (id: string) => TaskDetailSchema.parse(await (await call("GET", `/api/tasks/${id}`)).json());
    const add = async () => {
      const response = await call("POST", "/api/tasks", { botId: bot.id, title: "Draft", brief: "Prepare a draft." });
      expect(response.status).toBe(201);
      return TaskDetailSchema.parse(await response.json()).task;
    };
    async function receipt(job: BackgroundJob) {
      const [row] = await db.select().from(jobOutbox)
        .where(and(eq(jobOutbox.userId, userId), eq(jobOutbox.key, backgroundJobKey(job))));
      if (!row || row.operation !== "enqueue") throw new Error(`Missing ${job.name}`);
      return { userId, key: row.key, revision: row.revision };
    }
    async function continueRun(threadId: string, runId: string) {
      const payload = { userId, threadId, runId };
      await handlers["run.continue"](payload, await receipt({ name: "run.continue", payload }));
    }
    return { db, call, detail, add, bot, userId, handlers, receipt, continueRun };
  }

  test("stages the start and publishes a scoped change while keeping the task thread out of chats", async () => {
    const { db, userId, add, call, receipt } = await setup();
    const next = Promise.withResolvers<unknown>();
    const listener = await scratch.handle.listen(CHANGE_CHANNEL, (payload) => {
      const notification = ChangeNotificationSchema.parse(JSON.parse(payload));
      if (notification.change.topic === "tasks" && notification.userIds.includes(userId)) next.resolve(notification);
    });
    onTestFinished(() => listener.unlisten());
    const task = await add();
    expect(await next.promise).toEqual({ userIds: [userId], change: { topic: "tasks" } });
    expect(task.status).toBe("working");
    expect(await receipt({ name: "task.start", payload: { userId, taskId: task.id } })).toBeDefined();
    expect((await listThreadsForUser(db, { userId, limit: 20 })).threads).toHaveLength(0);
    expect(await archiveThread(db, { userId, threadId: task.threadId })).toBeUndefined();
    expect(await deleteThread(db, { userId, threadId: task.threadId })).toBe(false);
    const stranger = await seedActor(db);
    for (const [id, actor] of [[task.id, stranger], ["malformed", userId], [crypto.randomUUID(), userId]]) {
      for (const [method, suffix] of [["GET", ""], ["POST", "/actions"]]) {
        const response = await call(method!, `/api/tasks/${id}${suffix}`, undefined, actor);
        expect(response.status).toBe(404);
        expect(await response.json()).toEqual({ error: "not_found" });
      }
    }
    expect(TaskListSchema.parse(await (await call("GET", "/api/tasks", undefined, stranger)).json()).tasks).toEqual([]);
  });

  test("admits one run, publishes a proposal, and leaves confirmation to the person", async () => {
    vi.stubEnv("OWNBOT_MOBILE_PUSH_ENABLED", "true");
    const running = Promise.withResolvers<void>();
    const release = Promise.withResolvers<void>();
    const { add, detail, call, handlers, userId, db, receipt, continueRun } = await setup([
      { response: { kind: "tool-calls", calls: [
        { id: "call_progress", name: "task_update", arguments: JSON.stringify({ summary: "Drafted", note: "Outline complete." }) },
        { id: "call_proposal", name: "task_propose_done", arguments: JSON.stringify({ result: "Draft is ready." }) },
      ], before: async () => { running.resolve(); await release.promise; } } },
      { response: { kind: "stream", chunks: ["Draft ready for review."] } },
    ]);
    const [device] = await db.insert(hostDeviceKeys).values({
      userId, name: "Test phone", keyHash: crypto.randomUUID(), expiresAt: new Date(Date.now() + 60_000),
    }).returning();
    await registerMobilePush(db, userId, device!.id, "ExpoPushToken[task-review-fixture]");
    const task = await add();
    const path = `/api/tasks/${task.id}/actions`;
    expect((await call("POST", path, { action: "done" })).status).toBe(409);
    const payload = { userId, taskId: task.id };
    const start = await receipt({ name: "task.start", payload });
    await Promise.all([handlers["task.start"](payload, start), handlers["task.start"](payload, start)]);
    const [run] = await db.select().from(runs).where(eq(runs.threadId, task.threadId));
    const finished = continueRun(task.threadId, run!.id);
    try {
      await Promise.race([running.promise, finished.then(() => { throw new Error("Run ended before reaching the gate"); })]);
      expect((await detail(task.id)).task.status).toBe("working");
    } finally {
      release.resolve();
      await finished;
    }
    const review = await detail(task.id);
    expect(review.task).toMatchObject({ status: "review", state: "review", summary: "Drafted" });
    expect(review.updates.map(({ kind }) => kind)).toEqual(["proposed_done", "note"]);
    const [alert] = await db.select().from(mobilePushEvents).where(eq(mobilePushEvents.userId, userId));
    expect(alert?.kind).toBe("task_review");
    const push = { userId, eventId: alert!.id };
    expect(await claimMobilePush(db, push, await receipt({ name: "push.send", payload: push }), true))
      .toMatchObject({ taskId: task.id, kind: "task_review" });
    const logged = await db.select().from(events).where(eq(events.threadId, task.threadId)).orderBy(asc(events.seq));
    expect(logged.filter(({ type }) => type === "RUN_STARTED")).toHaveLength(1);
    expect(logged[0]?.type).toBe("RUN_STARTED");
    expect((await call("POST", path, { action: "done" })).status).toBe(204);
    expect((await detail(task.id)).task.status).toBe("done");
    expect((await call("POST", path, { action: "archive" })).status).toBe(204);
    expect((await detail(task.id)).task.archivedAt).not.toBeNull();
    expect((await call("POST", path, { action: "reopen" })).status).toBe(204);
    expect((await detail(task.id)).task.status).toBe("idle");
  });

  test("stages requested changes and ignores its old receipt after cancellation", async () => {
    const { add, detail, call, handlers, userId, db, receipt, continueRun } = await setup([
      { response: { kind: "tool-calls", calls: [
        { id: "call_first_proposal", name: "task_propose_done", arguments: JSON.stringify({ result: "First draft." }) },
      ] } },
      { response: { kind: "stream", chunks: ["First draft."] } },
    ]);
    const task = await add();
    const payload = { userId, taskId: task.id };
    await handlers["task.start"](payload, await receipt({ name: "task.start", payload }));
    const [run] = await db.select().from(runs).where(eq(runs.threadId, task.threadId));
    await continueRun(task.threadId, run!.id);
    const path = `/api/tasks/${task.id}/actions`;
    expect((await call("POST", path, { action: "request_changes", text: "Add the source figures." })).status).toBe(204);
    const reopened = await detail(task.id);
    expect(reopened.task.status).toBe("working");
    expect(reopened.updates[0]).toMatchObject({ kind: "reopened", text: "Add the source figures." });
    const followup = { ...payload, updateId: reopened.updates[0]!.id };
    const staged = await receipt({ name: "task.start", payload: followup });
    expect((await call("POST", path, { action: "cancel" })).status).toBe(204);
    await handlers["task.start"](followup, staged);
    expect((await detail(task.id)).task.status).toBe("cancelled");
    expect(await db.select().from(runs).where(eq(runs.threadId, task.threadId))).toHaveLength(1);
  });

  test("links tasks created without approval to the routine that created them", async () => {
    const { call, bot, continueRun } = await setup([
      { response: { kind: "tool-calls", calls: [{ id: "call_create", name: "task_create",
        arguments: JSON.stringify({ title: "Review inventory", brief: "Check the inventory report." }) }] } },
      { response: { kind: "stream", chunks: ["Created a follow-up."] } },
    ]);
    const created = await call("POST", "/api/routines", { botId: bot.id, name: "Inventory check-in",
      prompt: "Create a task for a concrete inventory follow-up.", crons: ["0 9 * * *"], timezone: "UTC" });
    const { schedule: routine } = ScheduleResponseSchema.parse(await created.json());
    const admitted = await call("POST", `/api/routines/${routine.id}/run`);
    const run = RoutineRunNowResponseSchema.parse(await admitted.json());
    if (!("runId" in run)) throw new Error("Expected a bot routine run");
    await continueRun(run.threadId, run.runId);
    const scheduled = TaskListSchema.parse(await (await call("GET", "/api/tasks?scope=scheduled")).json());
    expect(scheduled.tasks).toMatchObject([{ title: "Review inventory", source: "routine", scheduleId: routine.id, status: "working" }]);
    expect(scheduled.schedules).toMatchObject([{ id: routine.id, name: "Inventory check-in" }]);
  });

  test("a task a routine made cannot make another task", async () => {
    const create = (id: string, title: string) => ({ response: { kind: "tool-calls" as const, calls: [{ id, name: "task_create",
      arguments: JSON.stringify({ title, brief: "Follow up." }) }] } });
    const { call, bot, db, userId, handlers, receipt, continueRun } = await setup([
      create("call_first", "Review inventory"), { response: { kind: "stream", chunks: ["Created a follow-up."] } },
      create("call_second", "Review again"), { response: { kind: "stream", chunks: ["Could not hand off."] } },
    ]);
    const created = await call("POST", "/api/routines", { botId: bot.id, name: "Inventory check-in",
      prompt: "Create a task for a concrete inventory follow-up.", crons: ["0 9 * * *"], timezone: "UTC" });
    const { schedule: routine } = ScheduleResponseSchema.parse(await created.json());
    const run = RoutineRunNowResponseSchema.parse(await (await call("POST", `/api/routines/${routine.id}/run`)).json());
    if (!("runId" in run)) throw new Error("Expected a bot routine run");
    await continueRun(run.threadId, run.runId);
    const [first] = TaskListSchema.parse(await (await call("GET", "/api/tasks?scope=scheduled")).json()).tasks;
    if (!first) throw new Error("Expected the routine's task");

    const payload = { userId, taskId: first.id };
    await handlers["task.start"](payload, await receipt({ name: "task.start", payload }));
    const [taskRun] = await db.select().from(runs).where(eq(runs.threadId, first.threadId));
    await continueRun(first.threadId, taskRun!.id);
    const all = [
      ...TaskListSchema.parse(await (await call("GET", "/api/tasks?scope=scheduled")).json()).tasks,
      ...TaskListSchema.parse(await (await call("GET", "/api/tasks")).json()).tasks,
    ];
    expect(new Set(all.map(({ id }) => id))).toEqual(new Set([first.id]));
  });
});

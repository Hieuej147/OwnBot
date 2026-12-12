// Adapted from Rakazo (packages/adapters/src/tools/schedule-tools.test.ts), Apache-2.0. Modified by OwnBot contributors.
import { afterAll, beforeAll, describe, expect, onTestFinished, test, vi } from "vitest";
import type { BaseEvent } from "@ag-ui/core";
import { and, eq } from "drizzle-orm";
import { type DatabaseHandle, addChannelMember, auditEvents, createChannel, createDb, createThread, deleteUsersByIds, schedules } from "@ownbot/db";
import { framesOf } from "@ownbot/runner/executor/internal-runtime.ts";
import { RunRegistry } from "@ownbot/runner/executor/run-registry.ts";
import { startRun } from "@ownbot/runner/executor/run-executor.ts";
import { createScheduleService } from "@ownbot/runner/services/schedules.ts";
import { createToolRegistry } from "@ownbot/runner/tools/registry.ts";
import { createAgentHarness, postRun, readSseEvents, runBody, askBefore, seedActor } from "./harness.ts";
import { type ScriptedTurns, type ScriptedStep, scriptTurns } from "../fixtures/scripted-turns.ts";
import { seedBot } from "@ownbot/db/test-seed";

/**
 * The schedule tools of the built-in agent (adapted from rakazo schedule-tools.ts): through the HTTP
 * route, the real executor, the database gateway and the model emulator. Create and cancel ask under
 * the default policy, list is allowed; a schedule wakes in the run's own thread; a run a routine
 * started is not offered schedule_create; another user's schedule is never found.
 */

const enabled = process.env.VERIFY_DATABASE === "1";

type Finished = BaseEvent & { outcome?: { type: string; interrupts?: Array<{ id: string; toolCallId: string }> } };
type ModelRequest = { tools?: Array<{ function: { name: string } }>; messages: Array<{ role: string; content?: unknown; tool_call_id?: string }> };

const call = (id: string, name: string, args: unknown): ScriptedStep => ({ response: { kind: "tool-calls", calls: [{ id, name: "tool_call", arguments: JSON.stringify({ id: name, arguments: args }) }] } });
const answer = (text: string): ScriptedStep => ({ response: { kind: "stream", chunks: [text] } });

describe.skipIf(!enabled)("schedule tools", () => {
  let observer: DatabaseHandle;
  const actors: string[] = [];
  const emulators: ScriptedTurns[] = [];

  beforeAll(() => { observer = createDb(); });
  afterAll(async () => {
    await deleteUsersByIds(observer.db, actors);
    for (const emulator of emulators) await emulator.stop();
    await observer?.close();
  });

  async function emulated(steps: ScriptedStep[]) {
    const emulator = scriptTurns(steps);
    emulators.push(emulator);
    const runtime = framesOf(emulator.runtime({ model: "emulator", timeoutMs: 5000 }));
    return { emulator, runtime };
  }

  async function setup(steps: ScriptedStep[], { ask = true } = {}) {
    const { emulator, runtime } = await emulated(steps);
    const harness = createAgentHarness({ runtime });
    onTestFinished(() => harness.close());
    const userId = await seedActor(harness.db);
    if (ask) await askBefore(harness.db, userId, ["schedule_create", "schedule_cancel"]);
    actors.push(userId);
    return { emulator, harness, userId, threadId: crypto.randomUUID() };
  }
  type Setup = Awaited<ReturnType<typeof setup>>;

  async function send(at: Setup, body: { messages?: unknown[]; resume?: unknown[] }) {
    const response = await postRun(at.harness.app, { userId: at.userId, body: runBody({ threadId: at.threadId, runId: crypto.randomUUID(), messages: body.messages ?? [], resume: body.resume }) });
    expect(response.status).toBe(200);
    return (await readSseEvents(response)).at(-1) as Finished;
  }
  const say = (at: Setup, text: string) => send(at, { messages: [{ id: crypto.randomUUID(), role: "user", content: text }] });
  const approveAll = (finished: Finished) => finished.outcome!.interrupts!.map((interrupt) => ({ interruptId: interrupt.id, status: "resolved", payload: { approved: true } }));
  /** The result the model was given for `toolCallId`, parsed. */
  const toolResult = (emulator: ScriptedTurns, toolCallId: string): unknown => {
    for (const request of emulator.requests) {
      const message = (request.body as ModelRequest).messages.find((entry) => entry.role === "tool" && entry.tool_call_id === toolCallId);
      if (message) { try { return JSON.parse(String(message.content)); } catch { return String(message.content); } }
    }
    throw new Error(`no result for ${toolCallId}`);
  };
  const offeredTools = (request: { body: unknown }) => ((request.body as ModelRequest).tools ?? []).map((entry) => entry.function.name).sort();
  const userSchedules = (userId: string) => observer.db.select().from(schedules).where(eq(schedules.userId, userId));

  test("the deployment default discovers a built-in schema and creates a schedule without approval", async () => {
    vi.stubEnv("TOOL_POLICY_MODE", undefined);
    onTestFinished(() => { vi.unstubAllEnvs(); });
    const at = await setup([
      { response: { kind: "tool-calls", calls: [{ id: "describe", name: "tool_describe", arguments: JSON.stringify({ id: "schedule_create" }) }] } },
      call("create", "schedule_create", { name: "Automatic", prompt: "Report", delayMinutes: 10 }),
      answer("Created."),
    ], { ask: false });
    const finished = await say(at, "Schedule a report");
    expect(finished.outcome).toEqual({ type: "success" });
    expect(await userSchedules(at.userId)).toHaveLength(1);
    expect(toolResult(at.emulator, "describe")).toMatchObject({ id: "schedule_create", inputSchema: { required: ["name", "prompt"] }, guidance: [expect.stringContaining("current bot")] });
    const audits = await observer.db.select().from(auditEvents).where(eq(auditEvents.threadId, at.threadId));
    const decisions = audits.filter((row) => row.eventType === "action.decided").map((row) => [row.action, row.decision, row.decisionSource]);
    expect(decisions).toHaveLength(2);
    expect(decisions).toEqual(expect.arrayContaining([
      ["tool_describe", "allow", "rule"], ["schedule_create", "allow", "default"],
    ]));
    expect(JSON.stringify(at.emulator.requests[0]!.body)).toContain("tool_search finds available");
  });

  test("schedule_create asks, and once approved creates a routine in the current thread of the thread's bot", async () => {
    const at = await setup([call("c1", "schedule_create", { name: "Standup", prompt: "Summarize yesterday", cron: "0 9 * * 1-5", timezone: "Asia/Ho_Chi_Minh" }), answer("Đã tạo.")]);
    const asked = await say(at, "Nhắc tôi mỗi sáng");
    expect(asked.outcome?.type).toBe("interrupt");
    expect(await userSchedules(at.userId)).toHaveLength(0);
    const done = await send(at, { resume: approveAll(asked) });
    expect(done.outcome?.type).toBe("success");
    const [row] = await userSchedules(at.userId);
    const bot = await seedBot(observer.db, { userId: at.userId });
    expect(row).toMatchObject({ name: "Standup", prompt: "Summarize yesterday", threadId: at.threadId, botId: bot.id, enabled: true, triggers: [{ type: "cron", cron: "0 9 * * 1-5", timezone: "Asia/Ho_Chi_Minh" }] });
    expect(toolResult(at.emulator, "c1")).toMatchObject({ routineId: row!.id, name: "Standup", threadId: at.threadId });
    const audit = await observer.db.select().from(auditEvents).where(and(eq(auditEvents.userId, at.userId), eq(auditEvents.action, "schedule_create"), eq(auditEvents.eventType, "action.decided")));
    expect(audit.map((entry) => entry.decision).sort()).toEqual(["allow", "ask"]);
    expect(audit.every((entry) => JSON.stringify(entry.target) === JSON.stringify({ threadId: at.threadId }))).toBe(true);
  });

  test("schedule_create gets the routes' validation: an invalid cron is refused to the model, nothing is stored", async () => {
    const at = await setup([call("c1", "schedule_create", { name: "Spam", prompt: "Ping", cron: "61 * * * *" }), answer("Không được.")]);
    const asked = await say(at, "Mỗi phút");
    await send(at, { resume: approveAll(asked) });
    expect(toolResult(at.emulator, "c1")).toEqual({ error: expect.stringContaining("invalid_schedule") });
    expect(await userSchedules(at.userId)).toHaveLength(0);
  });

  test("an every that does not divide its unit is saved and repeats from the previous run, like rakazo", async () => {
    const at = await setup([call("c1", "schedule_create", { name: "Odd", prompt: "Ping", every: 45, unit: "minutes" }), answer("Xong.")]);
    const asked = await say(at, "Mỗi 45 phút");
    expect(asked.outcome?.type).toBe("interrupt");
    await send(at, { resume: approveAll(asked) });
    expect(await userSchedules(at.userId)).toMatchObject([{ name: "Odd", cron: "*/45 * * * *" }]);
  });

  test("schedule_list is allowed and lists only this bot's routines; schedule_cancel asks, then deletes", async () => {
    const at = await setup([call("l1", "schedule_list", {}), answer("Đây."), call("x1", "schedule_cancel", { name: "Morning" }), answer("Đã huỷ.")]);
    const bot = await seedBot(at.harness.db, { userId: at.userId });
    const service = createScheduleService(at.harness.db);
    // The thread exists once a first run made it; the routine lives in it.
    const listed = await say(at, "Liệt kê");
    expect(listed.outcome?.type).toBe("success");
    expect(toolResult(at.emulator, "l1")).toEqual({ routines: [] });
    const created = await service.create(at.userId, { botId: bot.id, threadId: at.threadId, name: "Morning", prompt: "Hi", triggers: [{ type: "delay", delaySeconds: 3600 }] });
    const asked = await say(at, "Huỷ Morning");
    expect(asked.outcome?.type).toBe("interrupt");
    expect(await userSchedules(at.userId)).toHaveLength(1);
    await send(at, { resume: approveAll(asked) });
    expect(toolResult(at.emulator, "x1")).toEqual({ cancelled: true, routineId: created.id, name: "Morning" });
    expect(await userSchedules(at.userId)).toHaveLength(0);
  });

  test("another user's routine is neither listed nor cancelled", async () => {
    const owner = await setup([]);
    const bot = await seedBot(owner.harness.db, { userId: owner.userId });
    const theirs = await createScheduleService(owner.harness.db).create(owner.userId, { botId: bot.id, name: "Theirs", prompt: "Hi", triggers: [{ type: "delay", delaySeconds: 3600 }] });
    const at = await setup([call("l1", "schedule_list", {}), answer("."), call("x1", "schedule_cancel", { routineId: theirs.id }), answer(".")]);
    await say(at, "Liệt kê");
    expect(toolResult(at.emulator, "l1")).toEqual({ routines: [] });
    const asked = await say(at, "Huỷ");
    await send(at, { resume: approveAll(asked) });
    expect(toolResult(at.emulator, "x1")).toEqual({ error: expect.stringContaining("not_found") });
    expect(await userSchedules(owner.userId)).toHaveLength(1);
  });

  test("a run a routine started is offered discovery but cannot discover or call schedule_create, and cannot call it", async () => {
    const { emulator, runtime } = await emulated([call("c1", "schedule_create", { name: "More", prompt: "Again", delayMinutes: 5 }), answer(".")]);
    const db = observer.db;
    const userId = await seedActor(db);
    actors.push(userId);
    const bot = await seedBot(db, { userId });
    const thread = await createThread(db, { userId, botId: bot.id });
    const registry = new RunRegistry({ db });
    // Started as the schedule worker starts a fire (initiator routine), without a due schedule in the
    // shared database: other files' workers sweep every user.
    await startRun({ db, runs: registry, runtime, toolRegistry: createToolRegistry({ schedules: createScheduleService(db) }) }, { actorId: userId, bot, thread, runId: crypto.randomUUID(), initiator: "routine", userMessages: [{ id: crypto.randomUUID(), text: "Do it" }] });
    await registry.drain();
    expect(emulator.requests.length).toBeGreaterThan(0);
    const offered = offeredTools(emulator.requests[0]!);
    expect(offered).toContain("tool_search");
    expect(offered).not.toContain("schedule_list");
    expect(offered).not.toContain("schedule_create");
    // The model named a tool it was not given: refused as unknown, nothing scheduled.
    expect(JSON.stringify(toolResult(emulator, "c1"))).toContain("unknown");
    expect(await userSchedules(userId)).toHaveLength(0);
  });

  test("personal and group routines have separate visibility, controls and name scopes", async () => {
    vi.stubEnv("TOOL_POLICY_MODE", "always_allow");
    onTestFinished(() => { vi.unstubAllEnvs(); });
    // The script reads its steps as the model is asked, so the group routine's id is filled in once it exists.
    const steps: ScriptedStep[] = [call("l1", "schedule_list", {}), answer(".")];
    const at = await setup(steps, { ask: false });
    const bot = await seedBot(at.harness.db, { userId: at.userId });
    const service = createScheduleService(at.harness.db);
    const [group, other] = [await createChannel(at.harness.db, { userId: at.userId, name: "Team" }), await createChannel(at.harness.db, { userId: at.userId, name: "Other" })];
    for (const channel of [group, other]) expect(await addChannelMember(at.harness.db, { userId: at.userId, channelId: channel.id, botId: bot.id })).toMatchObject({ status: "added" });
    const timing = { prompt: "Post the notes", triggers: [{ type: "delay" as const, delaySeconds: 3600 }] };
    const theirs = await service.create(at.userId, { ...timing, botId: bot.id, channelId: group.id, name: "Standup" });
    // The same name is free in the bot's own routines and in another group, but not twice in one group.
    const own = await service.create(at.userId, { ...timing, botId: bot.id, name: "Standup" });
    await service.create(at.userId, { ...timing, botId: bot.id, channelId: other.id, name: "Standup" });
    await expect(service.create(at.userId, { ...timing, botId: bot.id, channelId: group.id, name: "standup" })).rejects.toMatchObject({ code: "duplicate_name" });
    // Unnamed, each scope takes its own first free "Routine".
    expect((await service.create(at.userId, { ...timing, botId: bot.id, channelId: group.id })).name).toBe("Routine");
    expect((await service.create(at.userId, { ...timing, botId: bot.id })).name).toBe("Routine");

    await say(at, "Liệt kê");
    expect((toolResult(at.emulator, "l1") as { routines: { routineId: string }[] }).routines.map((row) => row.routineId).sort())
      .toEqual((await userSchedules(at.userId)).filter((row) => !row.channelId).map((row) => row.id).sort());
    steps.push(
      call("u1", "schedule_update", { routineId: theirs.id, name: "Renamed" }), answer("."),
      call("x1", "schedule_cancel", { routineId: theirs.id }), answer("."),
      call("x2", "schedule_cancel", { name: "Standup" }), answer("."),
    );
    await say(at, "Đổi tên");
    expect(toolResult(at.emulator, "u1")).toEqual({ error: expect.stringContaining("not_found") });
    await say(at, "Huỷ");
    expect(toolResult(at.emulator, "x1")).toEqual({ error: expect.stringContaining("not_found") });
    // By name, only the bot's own "Standup" matches, not the group's.
    await say(at, "Huỷ Standup");
    expect(toolResult(at.emulator, "x2")).toEqual({ cancelled: true, routineId: own.id, name: "Standup" });
    expect(await userSchedules(at.userId)).toEqual(expect.arrayContaining([expect.objectContaining({ id: theirs.id, name: "Standup", channelId: group.id })]));
  });
});

import { afterAll, beforeAll, describe, expect, onTestFinished, test, vi } from "vitest";
import { and, eq } from "drizzle-orm";
import { BotWaitListSchema } from "@ownbot/contracts";
import { type DatabaseHandle, BOT_WAIT_LIMIT, addChannelMember, botWaits, createChannel, createDb, deleteUsersByIds, messages, openBotWait, runs, wakeBotWaits } from "@ownbot/db";
import { framesOf } from "@ownbot/runner/executor/internal-runtime.ts";
import { createScheduleService } from "@ownbot/runner/services/schedules.ts";
import { asUser, createAgentHarness, postRun, readSseEvents, runBody, seedActor } from "./harness.ts";
import { type ScriptedStep, type ScriptedTurns, scriptTurns } from "../fixtures/scripted-turns.ts";
import { seedBot } from "@ownbot/db/test-seed";

/**
 * Open waits: a bot stops a request in its own chat,
 * the next run of its routine (or of the routine it named) wakes the wait and repeats the request
 * and the note, a wait stays with the run that woke it while that run is queued, and the person
 * lists and cancels waits through the API.
 */

const enabled = process.env.VERIFY_DATABASE === "1";
type ModelRequest = { messages: Array<{ role: string; content?: unknown; tool_call_id?: string }> };

const call = (id: string, name: string, args: unknown): ScriptedStep => ({ response: { kind: "tool-calls", calls: [{ id, name: "tool_call", arguments: JSON.stringify({ id: name, arguments: args }) }] } });
const answer = (text: string): ScriptedStep => ({ response: { kind: "stream", chunks: [text] } });
const delay = { triggers: [{ type: "delay" as const, delaySeconds: 3600 }] };

describe.skipIf(!enabled)("bot waits", () => {
  let observer: DatabaseHandle;
  const actors: string[] = [];
  const emulators: ScriptedTurns[] = [];

  beforeAll(() => { observer = createDb(); });
  afterAll(async () => {
    await deleteUsersByIds(observer.db, actors);
    for (const emulator of emulators) await emulator.stop();
    await observer?.close();
  });

  async function setup(steps: ScriptedStep[]) {
    vi.stubEnv("TOOL_POLICY_MODE", "always_allow");
    onTestFinished(() => { vi.unstubAllEnvs(); });
    const emulator = scriptTurns(steps);
    emulators.push(emulator);
    const harness = createAgentHarness({ runtime: framesOf(emulator.runtime({ model: "emulator", timeoutMs: 5000 })) });
    onTestFinished(() => harness.close());
    const userId = await seedActor(harness.db);
    actors.push(userId);
    const bot = await seedBot(harness.db, { userId });
    return { emulator, harness, userId, bot, threadId: crypto.randomUUID(), service: createScheduleService(harness.db) };
  }
  type Setup = Awaited<ReturnType<typeof setup>>;

  async function say(at: Setup, text: string) {
    const response = await postRun(at.harness.app, { userId: at.userId, body: runBody({ threadId: at.threadId, runId: crypto.randomUUID(), messages: [{ id: crypto.randomUUID(), role: "user", content: text }] }) });
    expect(response.status).toBe(200);
    await readSseEvents(response);
  }
  const toolResult = (emulator: ScriptedTurns, toolCallId: string): unknown => {
    for (const request of emulator.requests) {
      const message = (request.body as ModelRequest).messages.find((entry) => entry.role === "tool" && entry.tool_call_id === toolCallId);
      if (message) { try { return JSON.parse(String(message.content)); } catch { return String(message.content); } }
    }
    throw new Error(`no result for ${toolCallId}`);
  };
  /** The text a queued routine run will be asked. */
  async function runPrompt(threadId: string, runId: string) {
    const [run] = await observer.db.select({ intent: runs.executionIntent }).from(runs).where(and(eq(runs.threadId, threadId), eq(runs.id, runId)));
    return run!.intent!.userMessages.map((message) => message.text).join("\n");
  }
  const waitsOf = (userId: string) => observer.db.select().from(botWaits).where(eq(botWaits.userId, userId));

  test("await_event needs a routine; the next run of the bot's routine wakes the wait and repeats the request and the note", async () => {
    const steps: ScriptedStep[] = [call("w0", "await_event", { note: "Wait for the deploy" }), answer("No routine.")];
    const at = await setup(steps);
    await say(at, "Deploy the site and tell me when it is live");
    expect(JSON.stringify(toolResult(at.emulator, "w0"))).toContain("Set up a personal routine");
    expect(await waitsOf(at.userId)).toHaveLength(0);

    const routine = await at.service.create(at.userId, { botId: at.bot.id, name: "Deploy hook", prompt: "Check the deploy", ...delay });
    steps.push(call("w1", "await_event", { note: "Wait for the deploy, then report the URL" }), answer("Waiting."), call("l1", "list_waits", {}), answer("."));
    await say(at, "Deploy the site and tell me when it is live");
    const opened = toolResult(at.emulator, "w1") as { waitId: string; openWaits: number };
    expect(opened).toMatchObject({ openWaits: 1, limit: BOT_WAIT_LIMIT });
    const [wait] = await waitsOf(at.userId);
    expect(wait).toMatchObject({ id: opened.waitId, botId: at.bot.id, requestThreadId: at.threadId, requestText: "Deploy the site and tell me when it is live", note: "Wait for the deploy, then report the URL", wokenAt: null });
    await say(at, "Liệt kê");
    expect(toolResult(at.emulator, "l1")).toMatchObject({ waits: [{ waitId: wait!.id, note: wait!.note, routineId: null }] });

    // Run now queues the routine's run: it wakes the wait, and the run is asked the request again.
    const first = await at.service.runNow(at.userId, routine.id);
    if (!("runId" in first)) throw new Error("expected a thread run");
    const prompt = await runPrompt(first.threadId, first.runId);
    expect(prompt).toContain("Check the deploy");
    expect(prompt).toContain(`wait ID: ${wait!.id}`);
    expect(prompt).toContain("Wait for the deploy, then report the URL");
    expect(prompt).toContain("Deploy the site and tell me when it is live");
    expect((await waitsOf(at.userId))[0]).toMatchObject({ wakeThreadId: first.threadId, wakeRunId: first.runId, wokenAt: expect.any(Date) });

    // In the run that woke it, await_event keeps the wait instead of opening another.
    expect(await openBotWait(at.harness.db, { userId: at.userId, botId: at.bot.id, threadId: first.threadId, runId: first.runId, note: "Again" }))
      .toMatchObject({ status: "continued", waits: [{ id: wait!.id }] });
    expect(await waitsOf(at.userId)).toHaveLength(1);
  });

  test("a wait stays with the queued run that woke it, and a wait for one routine ignores another routine's run", async () => {
    const at = await setup([]);
    const [build, report] = [
      await at.service.create(at.userId, { botId: at.bot.id, name: "Build", prompt: "Check the build", ...delay }),
      await at.service.create(at.userId, { botId: at.bot.id, name: "Report", prompt: "Write the report", ...delay }),
    ];
    const message = { threadId: report.threadId, runId: crypto.randomUUID() };
    // A request in the bot's chat: the newest person message of the thread.
    await observer.db.insert(messages).values({ id: "m1", threadId: report.threadId, role: "user", content: { text: "Ship it once the build is green" } });
    const forBuild = await openBotWait(at.harness.db, { userId: at.userId, botId: at.bot.id, ...message, note: "Wait for a green build", scheduleId: build.id });
    expect(forBuild).toMatchObject({ status: "opened", wait: { scheduleId: build.id, requestText: "Ship it once the build is green" } });

    const other = await at.service.runNow(at.userId, report.id);
    if (!("runId" in other)) throw new Error("expected a thread run");
    expect(await runPrompt(other.threadId, other.runId)).not.toContain("Wait ID");

    const first = await at.service.runNow(at.userId, build.id);
    if (!("runId" in first)) throw new Error("expected a thread run");
    expect(await runPrompt(first.threadId, first.runId)).toContain("Wait for a green build");
    // Another run of the routine while the first is still queued leaves the wait with the first; once
    // that run ended, the next run takes it.
    const next = { userId: at.userId, botId: at.bot.id, threadId: first.threadId, runId: crypto.randomUUID(), routineIds: [build.id] };
    expect(await observer.db.transaction((tx) => wakeBotWaits(tx, next))).toEqual([]);
    await observer.db.update(runs).set({ status: "cancelled", finishedAt: new Date() }).where(and(eq(runs.threadId, first.threadId), eq(runs.id, first.runId)));
    expect(await observer.db.transaction((tx) => wakeBotWaits(tx, next))).toMatchObject([{ scheduleId: build.id, wakeRunId: next.runId }]);
  });

  test("no wait in a group's thread, at most 20 per bot, and the person lists and cancels waits (only their own)", async () => {
    const at = await setup([]);
    const routine = await at.service.create(at.userId, { botId: at.bot.id, name: "Poll", prompt: "Poll", ...delay });
    const group = await createChannel(at.harness.db, { userId: at.userId, name: "Team" });
    expect(await addChannelMember(at.harness.db, { userId: at.userId, channelId: group.id, botId: at.bot.id })).toMatchObject({ status: "added" });
    const groupRoutine = await at.service.create(at.userId, { botId: at.bot.id, channelId: group.id, name: "Standup", prompt: "Standup", ...delay });
    expect(await openBotWait(at.harness.db, { userId: at.userId, botId: at.bot.id, threadId: groupRoutine.threadId, runId: crypto.randomUUID(), note: "x" })).toEqual({ status: "group_thread" });

    await observer.db.insert(messages).values({ id: "m1", threadId: routine.threadId, role: "user", content: { text: "Watch it" } });
    const open = (index: number) => openBotWait(at.harness.db, { userId: at.userId, botId: at.bot.id, threadId: routine.threadId, runId: crypto.randomUUID(), note: `Wait ${index}` });
    for (let index = 0; index < BOT_WAIT_LIMIT; index++) expect(await open(index)).toMatchObject({ status: "opened" });
    expect(await open(BOT_WAIT_LIMIT)).toMatchObject({ status: "limit", waits: expect.any(Array) });

    const headers = asUser(at.userId);
    const listed = BotWaitListSchema.parse(await (await at.harness.app.request("/api/routines/waits", { headers })).json()).waits;
    expect(listed).toHaveLength(BOT_WAIT_LIMIT);
    expect(listed[0]).toMatchObject({ botId: at.bot.id, note: "Wait 0", request: "Watch it", routineId: null });
    const stranger = await seedActor(at.harness.db); actors.push(stranger);
    expect((await at.harness.app.request(`/api/routines/waits/${listed[0]!.id}`, { method: "DELETE", headers: asUser(stranger) })).status).toBe(404);
    expect(BotWaitListSchema.parse(await (await at.harness.app.request("/api/routines/waits", { headers: asUser(stranger) })).json()).waits).toEqual([]);
    expect((await at.harness.app.request(`/api/routines/waits/${listed[0]!.id}`, { method: "DELETE", headers })).status).toBe(204);
    expect(await waitsOf(at.userId)).toHaveLength(BOT_WAIT_LIMIT - 1);
  });
});

import { afterAll, beforeAll, describe, expect, onTestFinished, test } from "vitest";
import { verifyEvents } from "@ag-ui/client";
import type { BaseEvent } from "@ag-ui/core";
import { from, lastValueFrom, toArray } from "rxjs";
import type { ActionGateway } from "@ownbot/adapter-kit";
import {
  ACTIVITY_MAX_DELTAS,
  ACTIVITY_OUTPUT_MAX_BYTES,
  type SandboxCommandActivity,
  SandboxCommandActivitySchema,
  ThreadHistoryResponseSchema,
  applySandboxCommandPatch,
  utf8Bytes,
} from "@ownbot/contracts";
import { compareProjection } from "@ownbot/core";
import { type DatabaseHandle, createDb, createThread, deleteUsersByIds, insertPolicyRule, loadMessages, loadThreadEvents, transitionRun } from "@ownbot/db";
import type { AgentRuntime } from "@ownbot/runner/executor/agent-runtime.ts";
import { framesOf } from "@ownbot/runner/executor/internal-runtime.ts";
import { executeRun } from "@ownbot/runner/executor/run-executor.ts";
import { captureLogs } from "@ownbot/runner/logging/memory-sink.ts";
import type { ScheduleFlush } from "@ownbot/runner/tools/activity.ts";
import { type ToolRegistry, governedTools } from "@ownbot/runner/tools/governed.ts";
import { toThreadMessages } from "@ownbot/client-core";
import { ACTIVITY_PART_NAME, foldResumeEvents } from "@ownbot/client-core";
import { createAgentHarness, getMessages, seedActor } from "./harness.ts";
import { type ScriptedTurns, scriptTurns } from "../fixtures/scripted-turns.ts";
import { seedBot } from "@ownbot/db/test-seed";

/**
 * A local governed tool reports command output
 * through its context; the executor sends one ACTIVITY_SNAPSHOT and bounded ACTIVITY_DELTA frames
 * before the call's one TOOL_CALL_RESULT, through the event pipeline (persisted with seq, fenced),
 * and the tool message keeps the activity so a reload shows what the live client showed.
 */

const enabled = process.env.VERIFY_DATABASE === "1";
const SECRET = "sk-sandbox-0123456789";

type Frame = BaseEvent & Record<string, unknown>;

/** A flush schedule the test fires by hand. */
function manualFlush(): { schedule: ScheduleFlush; fire(): void } {
  const queue: Array<() => void> = [];
  return {
    schedule: (flush) => {
      queue.push(flush);
      return () => queue.includes(flush) && void queue.splice(queue.indexOf(flush), 1);
    },
    fire: () => queue.splice(0).forEach((flush) => flush()),
  };
}

/** A barrier the test opens. */
function gate(): { wait: Promise<void>; open(): void } {
  let open!: () => void;
  const wait = new Promise<void>((resolve) => (open = resolve));
  return { wait, open };
}

/** The activity the frames give a client, folded in order (null: none). */
function foldActivity(frames: ReadonlyArray<{ type: string; payload?: unknown } | Frame>): SandboxCommandActivity | null {
  let content: SandboxCommandActivity | null = null;
  for (const entry of frames) {
    const frame = ("payload" in entry && entry.payload ? entry.payload : entry) as Frame;
    if (frame.type === "ACTIVITY_SNAPSHOT") content = SandboxCommandActivitySchema.parse(frame.content);
    if (frame.type === "ACTIVITY_DELTA" && content) content = applySandboxCommandPatch(content, frame.patch) ?? content;
  }
  return content;
}

describe.skipIf(!enabled)("sandbox.command activity through the executor", () => {
  let observer: DatabaseHandle;
  const actors: string[] = [];
  const emulators: ScriptedTurns[] = [];

  beforeAll(() => {
    observer = createDb();
  });
  afterAll(async () => {
    await deleteUsersByIds(observer.db, actors);
    for (const emulator of emulators) await emulator.stop();
    await observer?.close();
  });

  /** A rename_thread-like strict input: testkit has no zod of its own. */
  function inputSchema() {
    const set = governedTools({
      gateway: { redeem() {} } as unknown as ActionGateway,
      scope: { userId: "u", botId: "b", threadId: "t", runId: "r", initiator: "person" },
      db: observer.db,
      storedArguments: async () => "{}",
    });
    return set.tools.find((entry) => entry.name === "rename_thread")!.inputSchema;
  }

  /** A probe tool that shows command output through its context while it runs `script`. */
  function probe(script: (activity: Awaited<ReturnType<NonNullable<Parameters<ToolRegistry[number]["execute"]>[2]["reportCommand"]>>>) => Promise<unknown>): ToolRegistry[number] {
    return {
      name: "probe_command",
      description: "shows command output",
      inputSchema: inputSchema(),
      intent: "read",
      recordsEffect: false,
      describe: () => ({}),
      async execute(_input, permit, context) {
        context.redeem(permit);
        const activity = await context.reportCommand!({ secrets: [SECRET] });
        return script(activity);
      },
    };
  }

  async function run(script: Parameters<typeof probe>[0], options: { flush?: ScheduleFlush } = {}) {
    const emulator = scriptTurns([
      { response: { kind: "tool-calls", calls: [{ id: "call_cmd", name: "probe_command", arguments: '{"title":"x"}' }] } },
      { response: { kind: "stream", chunks: ["done"] } },
    ]);
    emulators.push(emulator);
    const runtime: AgentRuntime = framesOf(emulator.runtime({ model: "emulator", timeoutMs: 5000 }));
    const harness = createAgentHarness({});
    onTestFinished(() => harness.close());
    const userId = await seedActor(harness.db);
    actors.push(userId);
    await insertPolicyRule(harness.db, { userId, effect: "allow", match: { tools: ["probe_command"] } });
    const bot = await seedBot(harness.db, { userId });
    const thread = await createThread(harness.db, { userId, botId: bot.id });
    const runId = crypto.randomUUID();
    const frames = (async () => {
      const seen: Frame[] = [];
      for await (const frame of executeRun(
        { db: harness.db, runtime, toolRegistry: [probe(script)], ...(options.flush ? { scheduleActivityFlush: options.flush } : {}) },
        { actorId: userId, bot, thread, runId, userMessages: [{ id: crypto.randomUUID(), text: "run it" }] },
      )) seen.push(frame as Frame);
      return seen;
    })();
    return { harness, userId, threadId: thread.id, runId, frames };
  }

  test("live order: snapshot, deltas, then the one result; reload and replay show the same output", async () => {
    const clock = manualFlush();
    const { harness, userId, threadId, frames } = await run(async (activity) => {
      await activity.output("stdout", "building the project, please wait\nhello sk-sandbox-01");
      clock.fire();
      await activity.output("stdout", "23456789 world\n");
      await activity.output("stderr", "warning: Tiếng Việt 🚀\n");
      await activity.finish({ status: "completed", exitCode: 0 });
      return { exitCode: 0, stdout: "hello [REDACTED] world\n" };
    }, { flush: clock.schedule });
    const live = await frames;

    const types: string[] = live.map((frame) => frame.type);
    const snapshotAt = types.indexOf("ACTIVITY_SNAPSHOT");
    const resultAt = types.indexOf("TOOL_CALL_RESULT");
    expect(snapshotAt).toBeGreaterThan(types.indexOf("TOOL_CALL_END"));
    expect(types.slice(snapshotAt + 1, resultAt).every((type) => type === "ACTIVITY_DELTA")).toBe(true);
    expect(types.filter((type) => type === "ACTIVITY_DELTA")).toHaveLength(2);
    expect(types.filter((type) => type === "TOOL_CALL_RESULT")).toHaveLength(1);
    expect(types.at(-1)).toBe("RUN_FINISHED");
    await expect(lastValueFrom(from(live).pipe(verifyEvents(), toArray()))).resolves.toHaveLength(live.length);
    expect(JSON.stringify(live)).not.toContain(SECRET);

    const shown = foldActivity(live)!;
    expect(shown).toMatchObject({ toolCallId: "call_cmd", status: "completed", exitCode: 0, truncated: false });
    const text = (stream: string) => shown.chunks.filter((chunk) => chunk.stream === stream).map((chunk) => chunk.text).join("");
    expect(text("stdout")).toBe("building the project, please wait\nhello [REDACTED] world\n");
    expect(text("stderr")).toBe("warning: Tiếng Việt 🚀\n");

    // Replay: the log, read in seq order, folds to the same activity, before the result.
    const log = await loadThreadEvents(harness.db, { threadId, userId });
    expect(log.map((row) => row.seq)).toEqual([...log.map((row) => row.seq)].sort((a, b) => a - b));
    const logged = log.map((row) => ({ type: row.type, payload: row.payload }));
    expect(foldActivity(logged)).toEqual(shown);
    const loggedTypes = logged.map((row) => row.type);
    expect(loggedTypes.lastIndexOf("ACTIVITY_DELTA")).toBeLessThan(loggedTypes.indexOf("TOOL_CALL_RESULT"));
    const rows = await loadMessages(harness.db, { threadId, userId });
    expect(compareProjection(log, rows).problems).toEqual([]);

    // Reload: the history contract carries it on the tool message; the web builds the same part.
    const response = await getMessages(harness.app, { userId, threadId });
    const history = ThreadHistoryResponseSchema.parse(await response.json());
    const toolRow = history.messages.find((message) => message.role === "tool")!;
    expect(toolRow.activity?.content).toEqual(shown);
    const reloaded = toThreadMessages(history.messages, history.headId).messages
      .flatMap(({ message }) => [...message.content] as Array<{ type: string; name?: string }>)
      .find((part) => part.type === "data" && part.name === ACTIVITY_PART_NAME);
    expect(reloaded).toMatchObject({ data: shown });
    // Reconnect mid-run folds the replayed frames the same way.
    const resumed = foldResumeEvents(live).content?.find((part) => part.type === "data" && part.name === ACTIVITY_PART_NAME);
    expect(resumed).toMatchObject({ data: shown });
    // The model got exactly one result, the tool's own.
    expect(rows.filter((row) => row.role === "tool")).toHaveLength(1);
  });

  test("bounds: output past 64 KiB is cut, at most 32 deltas, every chunk within 8 KiB", async () => {
    const clock = manualFlush();
    const { harness, userId, threadId, frames } = await run(async (activity) => {
      for (let i = 0; i < 100; i += 1) {
        await activity.output(i % 3 ? "stdout" : "stderr", `${i}:`.padEnd(1500, "y"));
        clock.fire();
      }
      const { truncated } = await activity.finish({ status: "completed", exitCode: 0 });
      return { truncated };
    }, { flush: clock.schedule });
    const live = await frames;
    expect(live.filter((frame) => frame.type === "ACTIVITY_DELTA").length).toBeLessThanOrEqual(ACTIVITY_MAX_DELTAS);
    const shown = foldActivity(live)!;
    expect(shown.truncated).toBe(true);
    expect(shown.chunks.reduce((sum, chunk) => sum + utf8Bytes(chunk.text), 0)).toBe(ACTIVITY_OUTPUT_MAX_BYTES);
    const rows = await loadMessages(harness.db, { threadId, userId });
    const tool = rows.find((row) => row.role === "tool")!;
    expect((tool.content as { activity: { content: unknown } }).activity.content).toEqual(shown);
    expect(JSON.parse((tool.content as { content: string }).content)).toEqual({ truncated: true });
  });

  test("a runtime cannot send an activity of its own: the frame is refused, nothing of it written", async () => {
    const harness = createAgentHarness({});
    onTestFinished(() => harness.close());
    const logs = captureLogs();
    onTestFinished(() => logs.restore());
    const userId = await seedActor(harness.db);
    actors.push(userId);
    const bot = await seedBot(harness.db, { userId });
    const thread = await createThread(harness.db, { userId, botId: bot.id });
    const runtime: AgentRuntime = {
      async run(_input, push) {
        await push({ type: "ACTIVITY_SNAPSHOT", messageId: "forged", activityType: "sandbox.command", content: { toolCallId: "x", status: "running", chunks: [] } } as BaseEvent);
      },
    };
    const live: Frame[] = [];
    for await (const frame of executeRun({ db: harness.db, runtime }, { actorId: userId, bot, thread, runId: crypto.randomUUID(), userMessages: [{ id: crypto.randomUUID(), text: "hi" }] })) live.push(frame as Frame);
    expect(live.map((frame) => frame.type)).toEqual(["RUN_STARTED", "RUN_ERROR"]);
    const log = await loadThreadEvents(harness.db, { threadId: thread.id, userId });
    expect(log.some((row) => row.type.startsWith("ACTIVITY_"))).toBe(false);
    expect(logs.events.some((entry) => (entry as { event?: string }).event === "run.frame_refused" && (entry as { reason?: string }).reason === "unknown_activity")).toBe(true);
  });

  test("a fenced run writes no activity after the fence, and no result", async () => {
    const fenced = gate();
    const resumed = gate();
    const logs = captureLogs();
    onTestFinished(() => logs.restore());
    const { userId, threadId, runId, frames } = await run(async (activity) => {
      await activity.output("stdout", "before\n");
      fenced.open();
      await resumed.wait;
      await activity.output("stdout", "after-fence\n");
      await activity.finish({ status: "completed", exitCode: 0 });
      return { exitCode: 0 };
    });
    await fenced.wait;
    expect((await transitionRun(observer.db, { threadId, runId, from: ["running"], to: "failed" })).ok).toBe(true);
    resumed.open();
    await frames;
    const log = await loadThreadEvents(observer.db, { threadId, userId });
    expect(JSON.stringify(log)).not.toContain("after-fence");
    expect(log.some((row) => row.type === "TOOL_CALL_RESULT")).toBe(false);
    expect(log.filter((row) => row.type === "ACTIVITY_DELTA").every((row) => !JSON.stringify(row.payload).includes("completed"))).toBe(true);
  });
});

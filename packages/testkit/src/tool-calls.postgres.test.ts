import { createHash } from "node:crypto";
import { afterAll, beforeAll, describe, expect, onTestFinished, test, vi } from "vitest";
import { verifyEvents } from "@ag-ui/client";
import type { BaseEvent } from "@ag-ui/core";
import { from, lastValueFrom, toArray } from "rxjs";
import { and, asc, eq, sql } from "drizzle-orm";
import type { ActionGateway } from "@ownbot/adapter-kit";
import { canonicalJson, compareProjection } from "@ownbot/core";
import {
  type DatabaseHandle,
  createDb,
  createThread,
  deleteUsersByIds,
  events,
  externalEffects,
  getThreadForUser,
  insertPolicyRule,
  listAuditEvents,
  loadMessages,
  loadThreadEvents,
  messages,
  runInterrupts,
  runs,
  transitionRun,
} from "@ownbot/db";
import { type AgentRuntime } from "@ownbot/runner/executor/agent-runtime.ts";
import { type ToolRegistry, governedTools } from "@ownbot/runner/tools/governed.ts";
import { captureLogs } from "@ownbot/runner/logging/memory-sink.ts";
import { executeRun } from "@ownbot/runner/executor/run-executor.ts";
import { framesOf } from "@ownbot/runner/executor/internal-runtime.ts";
import { type AgentHarness, createAgentHarness, postRun, readSseEvents, runBody, askBefore, seedActor } from "./harness.ts";
import { type ScriptedTurns, type ScriptedStep, scriptTurns } from "../fixtures/scripted-turns.ts";
import { seedBot } from "@ownbot/db/test-seed";

/**
 * The event pipeline stores TOOL_CALL_START/END/RESULT as boundaries and coalesces
 * TOOL_CALL_ARGS deltas by call. A
 * call runs only once its arguments are committed. Through the real executor, the database gateway
 * (default policy: get_current_time allowed, rename_thread asked) and the model emulator.
 */

const enabled = process.env.VERIFY_DATABASE === "1";

const usage = (prompt: number, completion: number) => ({
  prompt_tokens: prompt,
  completion_tokens: completion,
  total_tokens: prompt + completion,
});

type RequestBody = { messages: Array<{ role: string; content?: unknown; tool_calls?: Array<{ id: string }>; tool_call_id?: string }> };

describe.skipIf(!enabled)("tool calls through the event pipeline", () => {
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

  const answer = (text: string): ScriptedStep => ({ response: { kind: "stream", chunks: [text] } });

  async function emulate(steps: ScriptedStep[]): Promise<ScriptedTurns> {
    const emulator = scriptTurns(steps);
    emulators.push(emulator);
    return emulator;
  }

  function llmRuntime(emulator: ScriptedTurns): AgentRuntime {
    return framesOf(emulator.runtime({ model: "emulator",
      timeoutMs: 5000, }));
  }

  function harnessFor(emulator: ScriptedTurns): AgentHarness {
    const harness = createAgentHarness({ runtime: llmRuntime(emulator) });
    onTestFinished(() => harness.close());
    return harness;
  }

  async function actor(db: DatabaseHandle["db"]): Promise<string> {
    const id = await seedActor(db);
    await askBefore(db, id, ["rename_thread"]);
    actors.push(id);
    return id;
  }

  const verified = (frames: BaseEvent[]) => lastValueFrom(from(frames).pipe(verifyEvents(), toArray()));
  const bodies = (emulator: ScriptedTurns) => emulator.requests.map((request) => request.body as RequestBody);

  /** A registry entry's input schema, read through the governed tools (testkit has no zod). */
  function schemaOf(name: string) {
    const set = governedTools({
      // Never called: only the schema is read.
      gateway: { redeem() {} } as unknown as ActionGateway,
      scope: { userId: "u", botId: "b", threadId: "t", runId: "r", initiator: "person" },
      db: observer.db,
      storedArguments: async () => "{}",
    });
    return set.tools.find((entry) => entry.name === name)!.inputSchema;
  }

  async function chat(harness: AgentHarness, userId: string, threadId: string, text: string): Promise<BaseEvent[]> {
    const response = await postRun(harness.app, {
      userId,
      body: runBody({ threadId, messages: [{ id: crypto.randomUUID(), role: "user", content: text }] }),
    });
    expect(response.status).toBe(200);
    return readSseEvents(response);
  }

  test("a call and its result: boundary frames, args coalesced, messages and projection agree, audited", async () => {
    const args = '{"timeZone":"Asia/Ho_Chi_Minh"}';
    const emulator = await emulate([
      {
        response: {
          kind: "tool-calls",
          calls: [{ id: "call_time", name: "get_current_time", arguments: args, splitArgsAt: [3, 9, 20] }],
          usage: usage(20, 5),
        },
      },
      { response: { kind: "stream", chunks: ["Bây giờ là ", "10 giờ."], usage: usage(40, 6) } },
    ]);
    const harness = harnessFor(emulator);
    const userId = await actor(harness.db);
    const threadId = crypto.randomUUID();

    const frames = await chat(harness, userId, threadId, "Mấy giờ rồi?");

    expect(frames.map((frame) => frame.type)).toEqual([
      "RUN_STARTED",
      "TOOL_CALL_START",
      "TOOL_CALL_ARGS",
      "TOOL_CALL_ARGS",
      "TOOL_CALL_ARGS",
      "TOOL_CALL_ARGS",
      "TOOL_CALL_END",
      "TOOL_CALL_RESULT",
      "TEXT_MESSAGE_START",
      "TEXT_MESSAGE_CONTENT",
      "TEXT_MESSAGE_CONTENT",
      "TEXT_MESSAGE_END",
      "RUN_FINISHED",
    ]);
    expect(await verified(frames)).toHaveLength(frames.length);

    const rows = await loadMessages(harness.db, { threadId, userId });
    expect(rows.map((row) => row.role)).toEqual(["user", "assistant", "tool", "assistant"]);
    const [user, caller, result, answer] = rows;
    const start = frames[1] as BaseEvent & { toolCallId: string; parentMessageId: string; toolCallName: string };
    expect(start).toMatchObject({ toolCallId: "call_time", toolCallName: "get_current_time", parentMessageId: caller!.id });
    expect(caller!.content).toEqual({
      text: "",
      toolCalls: [{ id: "call_time", type: "function", function: { name: "get_current_time", arguments: args } }],
    });
    const resultFrame = frames[7] as BaseEvent & { messageId: string; content: string };
    expect(resultFrame).toMatchObject({ messageId: result!.id, toolCallId: "call_time", role: "tool" });
    expect(result!.content).toEqual({ toolCallId: "call_time", content: resultFrame.content });
    expect(JSON.parse(resultFrame.content)).toMatchObject({ timeZone: "Asia/Ho_Chi_Minh" });
    expect(answer!.content).toEqual({ text: "Bây giờ là 10 giờ." });
    expect(rows.map((row) => row.parentId)).toEqual([null, user!.id, caller!.id, result!.id]);
    expect(rows.slice(1).every((row) => row.runId === (frames[0] as BaseEvent & { runId: string }).runId)).toBe(true);

    const log = await loadThreadEvents(harness.db, { threadId, userId });
    const argsRows = log.filter((row) => row.type === "TOOL_CALL_ARGS");
    expect(argsRows.length).toBeLessThan(4);
    expect(argsRows.map((row) => (row.payload as { delta: string }).delta).join("")).toBe(args);
    expect(compareProjection(log, rows).problems).toEqual([]);

    const runId = (frames[0] as BaseEvent & { runId: string }).runId;
    expect(await listAuditEvents(harness.db, { userId, run: { threadId, runId } })).toEqual([
      expect.objectContaining({
        eventType: "action.decided",
        action: "get_current_time",
        decision: "allow",
        decisionSource: "rule",
        carriedOut: true,
        toolCallId: "call_time",
      }),
    ]);
    expect(bodies(emulator)[1]!.messages.at(-1)).toMatchObject({ role: "tool", tool_call_id: "call_time" });
  });

  /** Runs one executor run on a fresh thread of a fresh actor with the given tools, allowed. */
  async function executeWithTools(emulator: ScriptedTurns, registry: ToolRegistry) {
    const handle = createDb();
    onTestFinished(() => handle.close());
    const userId = await actor(handle.db);
    for (const entry of registry) await insertPolicyRule(handle.db, { userId, effect: "allow", match: { tools: [entry.name] } });
    const bot = await seedBot(handle.db, { userId });
    const thread = await createThread(handle.db, { userId, botId: bot.id });
    const runId = crypto.randomUUID();
    const run = (async () => {
      const frames: BaseEvent[] = [];
      for await (const frame of executeRun(
        { db: handle.db, runtime: llmRuntime(emulator), toolRegistry: registry },
        { actorId: userId, bot, thread, runId, userMessages: [{ id: crypto.randomUUID(), text: "go" }] },
      )) {
        frames.push(frame);
      }
      return frames;
    })();
    return { userId, threadId: thread.id, runId, run, db: handle.db };
  }

  test("a tool runs only once its arguments and its decision are committed: END in the log, arguments in messages.content, the audit row", async () => {
    const args = '{"title":"Kế hoạch 🚀"}';
    const emulator = await emulate([
      { response: { kind: "tool-calls", calls: [{ id: "call_probe", name: "probe_tool", arguments: args, splitArgsAt: [4, 11] }] } },
      { response: { kind: "stream", chunks: ["ok"] } },
    ]);
    const seen: Array<{ end: number; arguments: string | undefined; ran: unknown; decided: unknown[] }> = [];
    let where: { threadId: string; userId: string; runId: string } = { threadId: "", userId: "", runId: "" };
    const probe: ToolRegistry[number] = {
      name: "probe_tool",
      description: "records what is stored when it runs",
      inputSchema: schemaOf("rename_thread"),
      intent: "read",
      recordsEffect: false,
      describe: () => ({}),
      async execute(input, permit, context) {
        context.redeem(permit);
        // Read from another connection: only committed rows are visible.
        const ends = await observer.db
          .select()
          .from(events)
          .where(and(eq(events.threadId, where.threadId), eq(events.type, "TOOL_CALL_END")));
        const [caller] = await observer.db
          .select()
          .from(messages)
          .where(and(eq(messages.threadId, where.threadId), eq(messages.role, "assistant")))
          .orderBy(asc(messages.createdAt));
        const content = caller?.content as { toolCalls?: Array<{ function: { arguments: string } }> } | undefined;
        const decided = await listAuditEvents(observer.db, {
          userId: where.userId,
          run: { threadId: where.threadId, runId: where.runId },
        });
        seen.push({
          end: ends.length,
          arguments: content?.toolCalls?.[0]?.function.arguments,
          ran: input,
          decided: decided.map((row) => [row.eventType, row.decision, row.toolCallId]),
        });
        return { ok: true };
      },
    };

    const execution = await executeWithTools(emulator, [probe]);
    where = { threadId: execution.threadId, userId: execution.userId, runId: execution.runId };
    const frames = await execution.run;

    expect(seen).toEqual([
      {
        end: 1,
        arguments: args,
        ran: { title: "Kế hoạch 🚀" },
        decided: [["action.decided", "allow", "call_probe"]],
      },
    ]);
    expect(frames.at(-1)?.type).toBe("RUN_FINISHED");
  });

  test("a run fenced before TOOL_CALL_END commits never runs its tool", async () => {
    let entered!: () => void; const ready = new Promise<void>((resolve) => { entered = resolve; });
    let release!: () => void; const held = new Promise<void>((resolve) => { release = resolve; });
    onTestFinished(release);
    const emulator = await emulate([
      {
        response: {
          kind: "tool-calls",
          calls: [{ id: "call_late", name: "probe_tool", arguments: '{"title":"x"}', splitArgsAt: [3, 8] }],
          afterFrame: async (index) => { if (index === 0) { entered(); await held; } },
        },
      },
    ]);
    const executeSpy = vi.fn(async () => ({ ok: true }));
    const probe: ToolRegistry[number] = {
      name: "probe_tool",
      description: "must not run",
      inputSchema: schemaOf("rename_thread"),
      intent: "read",
      recordsEffect: false,
      describe: () => ({}),
      execute: executeSpy,
    };
    const logs = captureLogs();

    const execution = await executeWithTools(emulator, [probe]);
    // The provider holds the remaining arguments until the other writer fences the run.
    await ready;
    expect(
      (await transitionRun(observer.db, { threadId: execution.threadId, runId: execution.runId, from: ["running"], to: "failed" })).ok,
    ).toBe(true);
    release();
    await execution.run;
    logs.restore();

    expect(executeSpy).not.toHaveBeenCalled();
    const stored = await loadThreadEvents(execution.db, { threadId: execution.threadId, userId: execution.userId });
    expect(stored.some((row) => row.type === "TOOL_CALL_END" || row.type === "TOOL_CALL_RESULT")).toBe(false);
    expect(
      await listAuditEvents(execution.db, { userId: execution.userId, run: { threadId: execution.threadId, runId: execution.runId } }),
    ).toEqual([]);
  });

  const fingerprint = (args: unknown) => createHash("sha256").update(canonicalJson(args)).digest("hex");

  test("a call that needs approval: one provider request, nothing renamed, the run waits with its interrupt and intended effect", async () => {
    const emulator = await emulate([
      {
        response: {
          kind: "tool-calls",
          text: ["Tôi sẽ đổi tên cuộc trò chuyện."],
          calls: [{ id: "call_rename", name: "rename_thread", arguments: '{"title":"Kế hoạch"}' }],
        },
      },
      { response: { kind: "stream", chunks: ["must never be requested"] } },
    ]);
    const harness = harnessFor(emulator);
    const userId = await actor(harness.db);
    const threadId = crypto.randomUUID();

    const frames = await chat(harness, userId, threadId, "Đổi tên đi");

    expect(emulator.requests).toHaveLength(1);
    expect(frames.map((frame) => frame.type)).toEqual([
      "RUN_STARTED",
      "TEXT_MESSAGE_START",
      "TEXT_MESSAGE_CONTENT",
      "TEXT_MESSAGE_END",
      "TOOL_CALL_START",
      "TOOL_CALL_ARGS",
      "TOOL_CALL_END",
      "RUN_FINISHED",
    ]);
    expect(await verified(frames)).toHaveLength(frames.length);
    const rows = await loadMessages(harness.db, { threadId, userId });
    expect(rows.map((row) => [row.role, row.content])).toEqual([
      ["user", { text: "Đổi tên đi" }],
      [
        "assistant",
        {
          text: "Tôi sẽ đổi tên cuộc trò chuyện.",
          toolCalls: [{ id: "call_rename", type: "function", function: { name: "rename_thread", arguments: '{"title":"Kế hoạch"}' } }],
        },
      ],
    ]);
    // Not renamed: the title is still the server's, from the first message.
    expect(await getThreadForUser(harness.db, { threadId, userId })).toMatchObject({
      title: "Đổi tên đi",
      titleSource: "first_message",
    });
    const runId = (frames[0] as BaseEvent & { runId: string }).runId;
    const [ask] = await listAuditEvents(harness.db, { userId, run: { threadId, runId } });
    expect(ask).toMatchObject({ action: "rename_thread", decision: "ask", carriedOut: false, toolCallId: "call_rename", target: { threadId } });

    // The run waits: one terminal, RUN_FINISHED{interrupt}, and its status agrees.
    const [run] = await observer.db.select().from(runs).where(and(eq(runs.threadId, threadId), eq(runs.id, runId)));
    expect(run!.status).toBe("waiting_input");
    const log = await loadThreadEvents(harness.db, { threadId, userId });
    const terminals = log.filter((row) => row.runId === runId && (row.type === "RUN_FINISHED" || row.type === "RUN_ERROR"));
    expect(terminals).toHaveLength(1);
    expect(terminals[0]!.payload).toEqual(frames.at(-1));

    const [interrupt] = await observer.db.select().from(runInterrupts).where(eq(runInterrupts.threadId, threadId));
    const [effect] = await observer.db.select().from(externalEffects).where(eq(externalEffects.threadId, threadId));
    expect(interrupt).toMatchObject({
      userId,
      runId,
      kind: "approval_required",
      reason: "tool_call",
      toolCallId: "call_rename",
      anchorMessageId: rows[1]!.id,
      effectId: effect!.id,
      status: "pending",
    });
    const ttl = interrupt!.expiresAt.getTime() - interrupt!.createdAt.getTime();
    expect(Math.abs(ttl - 24 * 3_600_000)).toBeLessThan(60_000);
    expect(effect).toMatchObject({
      runId,
      toolCallId: "call_rename",
      tool: "rename_thread",
      intent: "write",
      status: "intended",
      argsFingerprint: fingerprint({ title: "Kế hoạch" }),
      decidedAuditId: ask!.id,
      executedRunId: null,
    });
    expect(frames.at(-1)).toEqual({
      type: "RUN_FINISHED",
      threadId,
      runId,
      outcome: {
        type: "interrupt",
        interrupts: [
          {
            id: interrupt!.id,
            reason: "tool_call",
            message: "Allow the assistant to run rename_thread?",
            toolCallId: "call_rename",
            responseSchema: {
              type: "object",
              properties: { approved: { type: "boolean" }, reason: { type: "string" } },
              required: ["approved"],
            },
            expiresAt: interrupt!.expiresAt.toISOString(),
            metadata: {
              ownbot: {
                kind: "approval_required",
                botId: interrupt!.botId,
                threadId,
                runId,
                toolCallId: "call_rename",
                toolName: "rename_thread",
              },
            },
          },
        ],
      },
    });
    expect(compareProjection(log, rows).problems).toEqual([]);
  });

  test("one step, one call allowed and one asked: the allowed one runs and has its result, the run waits on the other only", async () => {
    const emulator = await emulate([
      {
        response: {
          kind: "tool-calls",
          calls: [
            { id: "call_now", name: "get_current_time", arguments: "{}" },
            { id: "call_name", name: "rename_thread", arguments: '{"title":"Giờ"}' },
          ],
        },
      },
      { response: { kind: "stream", chunks: ["must never be requested"] } },
    ]);
    const harness = harnessFor(emulator);
    const userId = await actor(harness.db);
    const threadId = crypto.randomUUID();

    const frames = await chat(harness, userId, threadId, "Mấy giờ, rồi đổi tên");

    expect(emulator.requests).toHaveLength(1);
    expect(await verified(frames)).toHaveLength(frames.length);
    expect(frames.filter((frame) => frame.type === "TOOL_CALL_RESULT")).toEqual([
      expect.objectContaining({ toolCallId: "call_now" }),
    ]);
    const finished = frames.at(-1) as BaseEvent & { outcome: { type: string; interrupts: Array<{ toolCallId: string }> } };
    expect(finished.outcome.type).toBe("interrupt");
    expect(finished.outcome.interrupts.map((interrupt) => interrupt.toolCallId)).toEqual(["call_name"]);
    const pending = await observer.db.select().from(runInterrupts).where(eq(runInterrupts.threadId, threadId));
    expect(pending.map((row) => row.toolCallId)).toEqual(["call_name"]);
    // get_current_time is a read tool allowed at once: no effect of its own.
    const effects = await observer.db.select().from(externalEffects).where(eq(externalEffects.threadId, threadId));
    expect(effects.map((row) => [row.toolCallId, row.status])).toEqual([["call_name", "intended"]]);
    expect(compareProjection(await loadThreadEvents(harness.db, { threadId, userId }), await loadMessages(harness.db, { threadId, userId })).problems).toEqual([]);
  });

  test("an unknown tool: audited deny/unknown_tool, its error result stored and sent in metadata.ownbot", async () => {
    const emulator = await emulate([
      { response: { kind: "tool-calls", calls: [{ id: "call_nope", name: "delete_everything", arguments: "{}" }] } },
      { response: { kind: "stream", chunks: ["Không có công cụ đó."] } },
    ]);
    const harness = harnessFor(emulator);
    const userId = await actor(harness.db);
    const threadId = crypto.randomUUID();

    const frames = await chat(harness, userId, threadId, "Xoá hết");

    expect(await verified(frames)).toHaveLength(frames.length);
    expect(frames.find((frame) => frame.type === "TOOL_CALL_RESULT")).toMatchObject({
      toolCallId: "call_nope",
      content: "unknown tool",
      metadata: { ownbot: { error: "unknown_tool" } },
    });
    const rows = await loadMessages(harness.db, { threadId, userId });
    expect(rows.find((row) => row.role === "tool")?.content).toEqual({
      toolCallId: "call_nope",
      content: "unknown tool",
      error: "unknown_tool",
    });
    const runId = (frames[0] as BaseEvent & { runId: string }).runId;
    expect(await listAuditEvents(harness.db, { userId, run: { threadId, runId } })).toEqual([
      expect.objectContaining({
        eventType: "action.decided",
        action: "delete_everything",
        decision: "deny",
        decisionSource: "unknown_tool",
        carriedOut: false,
        toolCallId: "call_nope",
      }),
    ]);
    expect(compareProjection(await loadThreadEvents(harness.db, { threadId, userId }), rows).problems).toEqual([]);
  });

  test("the next turn sends each call with its result, and leaves out a call that has none", async () => {
    const emulator = await emulate([
      { response: { kind: "tool-calls", calls: [{ id: "call_t1", name: "get_current_time", arguments: "{}" }] } },
      { response: { kind: "stream", chunks: ["10 giờ."] } },
      { response: { kind: "tool-calls", calls: [{ id: "call_r1", name: "rename_thread", arguments: '{"title":"A"}' }] } },
      { response: { kind: "stream", chunks: ["Chào."] } },
    ]);
    const harness = harnessFor(emulator);
    const userId = await actor(harness.db);
    const threadId = crypto.randomUUID();

    await chat(harness, userId, threadId, "Mấy giờ?");
    await chat(harness, userId, threadId, "Đổi tên");
    // The rename waits for an approval that never comes: once it expires, the thread takes messages.
    await observer.db
      .update(runInterrupts)
      .set({ expiresAt: sql`now() - interval '1 second'` })
      .where(eq(runInterrupts.threadId, threadId));
    await chat(harness, userId, threadId, "Chào");

    const last = bodies(emulator).at(-1)!.messages.filter((message) => message.role !== "system");
    expect(last.map((message) => message.role)).toEqual(["user", "assistant", "tool", "assistant", "user", "user"]);
    expect(last[1]!.tool_calls?.map((call) => call.id)).toEqual(["call_t1"]);
    expect(last[2]).toMatchObject({ tool_call_id: "call_t1" });
    expect(JSON.stringify(last)).not.toContain("call_r1");
  });

  test("the model is offered the tools only while the policy allows or asks about one of them", async () => {
    const emulator = await emulate([answer("a"), answer("b")]);
    const harness = harnessFor(emulator);
    const userId = await actor(harness.db);

    await chat(harness, userId, crypto.randomUUID(), "Chào");
    // A deny for everything: no tool may run, so none is offered.
    await insertPolicyRule(harness.db, { userId, effect: "deny", match: {} });
    await chat(harness, userId, crypto.randomUUID(), "Chào");

    const [withTools, without] = emulator.requests.map((request) => request.body as { tools?: Array<{ function: { name: string } }> });
    expect(withTools!.tools?.map((entry) => entry.function.name).sort()).toEqual(["get_current_time", "read_tool_result", "rename_thread", "tool_call", "tool_describe", "tool_search"]);
    expect(without).not.toHaveProperty("tools");
  });

  test("CLI bot arguments over 1 MiB: stored and sent only up to the limit, the call never runs (invalid_arguments)", async () => {
    const big = JSON.stringify({ title: "ệ".repeat(400_000) });
    expect(Buffer.byteLength(big, "utf8")).toBeGreaterThan(1024 * 1024);
    const emulator = await emulate([
      {
        response: {
          kind: "tool-calls",
          calls: [{ id: "call_big", name: "probe_tool", arguments: big, splitArgsAt: Array.from({ length: 11 }, (_, index) => (index + 1) * 35_000) }],
        },
      },
      answer("ok"),
    ]);
    const executeSpy = vi.fn(async () => ({ ok: true }));
    const probe: ToolRegistry[number] = {
      name: "probe_tool",
      description: "must not run",
      // Any object, so the arguments reach the governed layer whatever their size (testkit has no zod).
      inputSchema: (schemaOf("get_current_time") as unknown as { passthrough(): ToolRegistry[number]["inputSchema"] }).passthrough(),
      intent: "read",
      recordsEffect: false,
      describe: () => ({}),
      execute: executeSpy,
    };

    const execution = await executeWithTools(emulator, [probe]);
    const frames = await execution.run;

    expect(executeSpy).not.toHaveBeenCalled();
    expect(await verified(frames)).toHaveLength(frames.length);
    const sent = frames
      .filter((frame) => frame.type === "TOOL_CALL_ARGS")
      .map((frame) => (frame as BaseEvent & { delta: string }).delta)
      .join("");
    expect(Buffer.byteLength(sent, "utf8")).toBeGreaterThan(32 * 1024);
    expect(Buffer.byteLength(sent, "utf8")).toBeLessThanOrEqual(1024 * 1024);
    expect(big.startsWith(sent)).toBe(true);
    expect(frames.find((frame) => frame.type === "TOOL_CALL_RESULT")).toMatchObject({
      toolCallId: "call_big",
      content: "arguments too large",
      metadata: { ownbot: { error: "invalid_arguments" } },
    });
    const rows = await loadMessages(execution.db, { threadId: execution.threadId, userId: execution.userId });
    const stored = (rows.find((row) => row.role === "assistant")!.content as { toolCalls: Array<{ function: { arguments: string } }> })
      .toolCalls[0]!.function.arguments;
    expect(stored).toBe(sent);
    expect(
      compareProjection(await loadThreadEvents(execution.db, { threadId: execution.threadId, userId: execution.userId }), rows).problems,
    ).toEqual([]);
  });

  test("a result over 64 KiB is cut and marked truncated, the same in the stream, the thread and the model's next request", async () => {
    const emulator = await emulate([
      { response: { kind: "tool-calls", calls: [{ id: "call_long", name: "probe_tool", arguments: "{}" }] } },
      answer("ok"),
    ]);
    const probe: ToolRegistry[number] = {
      name: "probe_tool",
      description: "returns a long text",
      inputSchema: schemaOf("get_current_time"),
      intent: "read",
      recordsEffect: false,
      describe: () => ({}),
      async execute(_input, permit, context) {
        context.redeem(permit);
        return { text: "Dữ liệu 🚀 ".repeat(8_000) };
      },
    };

    const execution = await executeWithTools(emulator, [probe]);
    const frames = await execution.run;

    const result = frames.find((frame) => frame.type === "TOOL_CALL_RESULT") as BaseEvent & { content: string };
    expect(result).toMatchObject({ toolCallId: "call_long", metadata: { ownbot: { error: "truncated" } } });
    expect(Buffer.byteLength(result.content, "utf8")).toBeLessThanOrEqual(64 * 1024);
    const rows = await loadMessages(execution.db, { threadId: execution.threadId, userId: execution.userId });
    expect(rows.find((row) => row.role === "tool")!.content).toEqual({
      toolCallId: "call_long",
      content: result.content,
      error: "truncated",
    });
    const sentToModel = (emulator.requests[1]!.body as RequestBody).messages.filter((message) => message.role === "tool");
    expect(sentToModel).toEqual([{ role: "tool", tool_call_id: "call_long", content: result.content }]);
  });
});

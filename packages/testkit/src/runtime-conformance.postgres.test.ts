import { createEchoRuntime } from "./echo-runtime.ts";
import type { BaseEvent } from "@ag-ui/core";
import { verifyEvents } from "@ag-ui/client";
import { from, lastValueFrom, toArray } from "rxjs";
import { afterAll, beforeAll, describe, expect, onTestFinished, test } from "vitest";
import { type DatabaseHandle, createDb, deleteUsersByIds, loadThreadEvents } from "@ownbot/db";
import { type AgentRuntime } from "@ownbot/runner/executor/agent-runtime.ts";
import { framesOf } from "@ownbot/runner/executor/internal-runtime.ts";
import { toWireEvent } from "@ownbot/runner/agui/event-log.ts";
import {
  type AgentHarness,
  type RuntimeScript,
  createAgentHarness,
  postRun,
  readSseEvents,
  runBody,
  scriptedRuntime,
  askBefore, seedActor,
} from "./harness.ts";
import { type ScriptedTurns, type ScriptedStep, scriptTurns } from "../fixtures/scripted-turns.ts";
import { env } from "@ownbot/runner/env.ts";
import { createIngress } from "@ownbot/runner/agui/ingress.ts";

/**
 * Runtime conformance: whatever a runtime does, the run's stream and
 * its stored log are each one valid AG-UI 0.0.59 run, RUN_STARTED … RUN_FINISHED | RUN_ERROR, that
 * verifyEvents accepts. Here the local runtimes, through framesOf, the HTTP route and the executor.
 */

const enabled = process.env.VERIFY_DATABASE === "1";

type Terminal = { type: string; code?: string; outcome?: { type: string; interrupts?: Array<{ id: string }> } };

const answer = (text: string): ScriptedStep => ({ response: { kind: "stream", chunks: [text] } });
const RENAME: ScriptedStep = {
  response: {
    kind: "tool-calls",
    text: ["Tôi sẽ đổi tên."],
    calls: [{ id: "call_rename", name: "rename_thread", arguments: '{"title":"Kế hoạch"}' }],
  },
};

describe.skipIf(!enabled)("runtime conformance: every run verifies, live and from the log", () => {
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

  const verified = (frames: BaseEvent[]) => lastValueFrom(from(frames).pipe(verifyEvents(), toArray()));

  async function llmRuntime(steps: ScriptedStep[]): Promise<AgentRuntime> {
    const emulator = scriptTurns(steps);
    emulators.push(emulator);
    return framesOf(
      emulator.runtime({ model: "emulator", timeoutMs: 5000 }),
    );
  }

  async function harnessOn(runtime: AgentRuntime): Promise<{ harness: AgentHarness; userId: string }> {
    const harness = createAgentHarness({ runtime });
    onTestFinished(() => harness.close());
    const userId = await seedActor(harness.db);
    await askBefore(harness.db, userId, ["rename_thread"]);
    actors.push(userId);
    return { harness, userId };
  }

  /** Plays one run; checks its live frames and its stored log with verifyEvents. Returns its terminal. */
  async function conformingRun(
    at: { harness: AgentHarness; userId: string },
    input: { threadId: string; messages?: unknown[]; resume?: unknown[] },
  ): Promise<{ terminal: Terminal; frames: BaseEvent[] }> {
    const runId = crypto.randomUUID();
    const response = await postRun(at.harness.app, {
      userId: at.userId,
      body: runBody({ threadId: input.threadId, runId, messages: input.messages ?? [], resume: input.resume }),
    });
    expect(response.status).toBe(200);
    const frames = await readSseEvents(response);
    expect(await verified(frames)).toHaveLength(frames.length);
    expect(frames[0]).toMatchObject({ type: "RUN_STARTED", threadId: input.threadId, runId });
    expect(["RUN_FINISHED", "RUN_ERROR"]).toContain(frames.at(-1)?.type);

    await at.harness.runs.drain();
    const rows = await loadThreadEvents(observer.db, { threadId: input.threadId, userId: at.userId });
    const replayed = rows
      .filter((row) => row.runId === runId)
      .map((row) => toWireEvent(row))
      .filter((frame): frame is BaseEvent => frame !== null);
    expect(await verified(replayed)).toHaveLength(replayed.length);
    expect(replayed.at(-1)).toEqual(frames.at(-1));
    return { terminal: frames.at(-1) as Terminal, frames };
  }

  test("shared pipeline caps arbitrary AgentRuntime reasoning and closes unfinished blocks", async () => {
    const runtime: AgentRuntime = { async run(_input, emit) {
      for (let n = 0; n < 6; n += 1) {
        const messageId = `reasoning-${n}`;
        await emit({ type: "REASONING_START", messageId } as BaseEvent);
        await emit({ type: "REASONING_MESSAGE_START", messageId, role: "reasoning" } as BaseEvent);
        await emit({ type: "REASONING_MESSAGE_CONTENT", messageId, delta: "é".repeat(20_000) } as BaseEvent);
        if (n < 5) {
          await emit({ type: "REASONING_MESSAGE_END", messageId } as BaseEvent);
          await emit({ type: "REASONING_END", messageId } as BaseEvent);
        }
      }
      await emit({ type: "RUN_FINISHED", threadId: _input.threadId, runId: _input.runId } as BaseEvent);
    } };
    const at = await harnessOn(runtime);
    const { frames, terminal } = await conformingRun(at, { threadId: crypto.randomUUID(), messages: [{ id: crypto.randomUUID(), role: "user", content: "hi" }] });
    expect(terminal.type).toBe("RUN_FINISHED");
    const contents = frames.filter((f) => f.type === "REASONING_MESSAGE_CONTENT") as Array<BaseEvent & { delta: string }>;
    expect(contents.reduce((sum, f) => sum + Buffer.byteLength(f.delta), 0)).toBe(64 * 1024);
    expect(contents.every((f) => Buffer.byteLength(f.delta) <= 16 * 1024)).toBe(true);
    const ends = frames.filter((f) => f.type === "REASONING_MESSAGE_END");
    expect(ends).toHaveLength(6);
    expect(ends.every((f) => (f as BaseEvent & { metadata: { ownbot: { truncated: boolean } } }).metadata.ownbot.truncated)).toBe(true);
  });

  test("reasoning cannot reuse a user message id in the shared pipeline", async () => {
    const messageId = crypto.randomUUID();
    const runtime: AgentRuntime = { async run(input, emit) {
      await emit({ type: "REASONING_START", messageId } as BaseEvent);
      await emit({ type: "REASONING_MESSAGE_START", messageId, role: "reasoning" } as BaseEvent);
      await emit({ type: "REASONING_MESSAGE_CONTENT", messageId, delta: "private" } as BaseEvent);
      await emit({ type: "RUN_FINISHED", threadId: input.threadId, runId: input.runId } as BaseEvent);
    } };
    const at = await harnessOn(runtime);
    const { frames, terminal } = await conformingRun(at, { threadId: crypto.randomUUID(), messages: [{ id: messageId, role: "user", content: "hi" }] });
    expect(terminal).toMatchObject({ type: "RUN_ERROR", code: "internal" });
    expect(frames.some((f) => f.type.startsWith("REASONING"))).toBe(false);
  });

  test.each(["REASONING_MESSAGE_START", "REASONING_MESSAGE_CHUNK"])("refused %s closes only starts that were written", async (type) => {
    const messageId = crypto.randomUUID();
    const runtime: AgentRuntime = { async run(_input, emit) {
      await emit({ type: "REASONING_START", messageId: "span" } as BaseEvent);
      await emit({ type, messageId, role: "reasoning", delta: "private" } as BaseEvent);
    } };
    const at = await harnessOn(runtime);
    const { frames, terminal } = await conformingRun(at, { threadId: crypto.randomUUID(), messages: [{ id: messageId, role: "user", content: "hi" }] });
    expect(terminal.type).toBe("RUN_ERROR");
    expect(frames.filter((f) => f.type === "REASONING_MESSAGE_END")).toEqual([]);
    expect(frames.filter((f) => f.type === "REASONING_END")).toHaveLength(1);
  });

  test("gate-created chunk start is refused before it is published", async () => {
    const messageId = crypto.randomUUID();
    const runtime: AgentRuntime = { async run(_input, emit) {
      await emit({ type: "REASONING_MESSAGE_CHUNK", messageId, delta: "private" } as BaseEvent);
    } };
    const at = await harnessOn(runtime);
    const { frames, terminal } = await conformingRun(at, { threadId: crypto.randomUUID(), messages: [{ id: messageId, role: "user", content: "hi" }] });
    expect(terminal.type).toBe("RUN_ERROR");
    expect(frames.some((f) => f.type.startsWith("REASONING"))).toBe(false);
  });

  test("server truncation survives remote ingress and the shared executor gate", async () => {
    const runtime: AgentRuntime = { async run(input, emit) {
      const ingress = createIngress(input);
      for (const frame of [
        { type: "RUN_STARTED", threadId: input.threadId, runId: input.runId },
        { type: "REASONING_MESSAGE_CHUNK", messageId: "r", delta: "é".repeat(20000) },
        { type: "RUN_FINISHED", threadId: input.threadId, runId: input.runId },
      ]) for (const normalized of ingress.accept(JSON.stringify(frame))) await emit(normalized);
    } };
    const at = await harnessOn(runtime);
    const { frames } = await conformingRun(at, { threadId: crypto.randomUUID(), messages: [{ id: crypto.randomUUID(), role: "user", content: "hi" }] });
    expect(frames.find((f) => f.type === "REASONING_MESSAGE_END")).toMatchObject({ metadata: { ownbot: { truncated: true, interrupted: true } } });
  });

  test("counts every reasoning message inside a shared span against maxMessages", async () => {
    const previous = env.frameGate.maxMessages;
    // The span counts once, then each message.
    env.frameGate.maxMessages = 3;
    onTestFinished(() => { env.frameGate.maxMessages = previous; });
    const runtime: AgentRuntime = { async run(_input, emit) {
      await emit({ type: "REASONING_START", messageId: "span" } as BaseEvent);
      for (let n = 0; n < 3; n++) {
        await emit({ type: "REASONING_MESSAGE_START", messageId: `m-${n}`, role: "reasoning" } as BaseEvent);
        await emit({ type: "REASONING_MESSAGE_END", messageId: `m-${n}` } as BaseEvent);
      }
    } };
    const at = await harnessOn(runtime);
    const { frames, terminal } = await conformingRun(at, { threadId: crypto.randomUUID(), messages: [{ id: crypto.randomUUID(), role: "user", content: "hi" }] });
    expect(terminal.type).toBe("RUN_ERROR");
    expect(frames.filter((f) => f.type === "REASONING_MESSAGE_START")).toHaveLength(2);
  });

  test("counts reasoning spans without messages against maxMessages", async () => {
    const previous = env.frameGate.maxMessages;
    env.frameGate.maxMessages = 2;
    onTestFinished(() => { env.frameGate.maxMessages = previous; });
    const runtime: AgentRuntime = { async run(_input, emit) {
      for (let n = 0; n < 3; n++) {
        await emit({ type: "REASONING_START", messageId: `s-${n}` } as BaseEvent);
        await emit({ type: "REASONING_END", messageId: `s-${n}` } as BaseEvent);
      }
    } };
    const at = await harnessOn(runtime);
    const { frames, terminal } = await conformingRun(at, { threadId: crypto.randomUUID(), messages: [{ id: crypto.randomUUID(), role: "user", content: "hi" }] });
    expect(terminal.type).toBe("RUN_ERROR");
    expect(frames.filter((f) => f.type === "REASONING_START")).toHaveLength(2);
  });

  const userMessage = (text: string) => ({ id: crypto.randomUUID(), role: "user", content: text });

  const llmScenarios: Array<{ name: string; steps: ScriptedStep[]; terminal: Terminal }> = [
    { name: "text reply", steps: [answer("Xin chào")], terminal: { type: "RUN_FINISHED", outcome: { type: "success" } } },
    {
      name: "allowed tool call, then a reply",
      steps: [
        { response: { kind: "tool-calls", calls: [{ id: "call_time", name: "get_current_time", arguments: "{}", splitArgsAt: [1] }] } },
        answer("Bây giờ là trưa."),
      ],
      terminal: { type: "RUN_FINISHED", outcome: { type: "success" } },
    },
    { name: "tool call waiting for approval", steps: [RENAME], terminal: { type: "RUN_FINISHED", outcome: { type: "interrupt" } } },
    { name: "provider error before any token", steps: [{ response: { kind: "error", status: 500, message: "upstream" } }], terminal: { type: "RUN_ERROR", code: "provider" } },
    {
      name: "provider error mid-message",
      steps: [{ response: { kind: "midstream-error", chunks: ["Một ", "nửa"], errorMessage: "boom" } }],
      terminal: { type: "RUN_ERROR" },
    },
  ];

  for (const scenario of llmScenarios) {
    test(`llm runtime: ${scenario.name}`, async () => {
      const at = await harnessOn(await llmRuntime(scenario.steps));
      const { terminal } = await conformingRun(at, { threadId: crypto.randomUUID(), messages: [userMessage("chào")] });
      expect(terminal).toMatchObject(scenario.terminal);
    });
  }

  test("llm runtime: a resumed approval runs the tool and replies", async () => {
    const at = await harnessOn(await llmRuntime([RENAME, answer("Đã đổi tên.")]));
    const threadId = crypto.randomUUID();
    const first = await conformingRun(at, { threadId, messages: [userMessage("Đổi tên")] });
    const interrupts = first.terminal.outcome?.interrupts ?? [];
    expect(interrupts).toHaveLength(1);
    const { terminal, frames } = await conformingRun(at, {
      threadId,
      resume: interrupts.map((interrupt) => ({ interruptId: interrupt.id, status: "resolved", payload: { approved: true } })),
    });
    expect(terminal).toMatchObject({ type: "RUN_FINISHED", outcome: { type: "success" } });
    expect(frames.map((frame) => frame.type)).toContain("TOOL_CALL_RESULT");
  });

  test("echo runtime", async () => {
    const at = await harnessOn(framesOf(createEchoRuntime({ chunkSize: 2 })));
    const { terminal } = await conformingRun(at, { threadId: crypto.randomUUID(), messages: [userMessage("xin chào")] });
    expect(terminal).toMatchObject({ type: "RUN_FINISHED" });
  });

  const ids = (input: { threadId: string; runId: string }) => ({ threadId: input.threadId, runId: input.runId });

  const scriptedScenarios: Array<{ name: string; script: (harness: AgentHarness) => RuntimeScript; terminal: Terminal }> = [
    {
      name: "a delta for a message never opened",
      script: () => async (input, events) => {
        await events({ type: "thread.progress", payload: { ...ids(input), messageId: crypto.randomUUID(), delta: "x" } });
        await events({ type: "run.completed", payload: ids(input) });
      },
      terminal: { type: "RUN_FINISHED" },
    },
    {
      name: "completed with a message and a tool call left open",
      script: () => async (input, events) => {
        const messageId = crypto.randomUUID();
        await events({ type: "thread.message.created", payload: { ...ids(input), messageId, role: "assistant" } });
        await events({ type: "thread.progress", payload: { ...ids(input), messageId, delta: "Đang gọi" } });
        await events({
          type: "tool.call.started",
          payload: { ...ids(input), toolCallId: "call_open", toolName: "get_current_time", parentMessageId: messageId },
        });
        await events({ type: "tool.call.args", payload: { ...ids(input), toolCallId: "call_open", delta: "{" } });
        await events({ type: "run.completed", payload: ids(input) });
      },
      terminal: { type: "RUN_FINISHED" },
    },
    {
      name: "the runtime ends without a terminal",
      script: () => async (input, events) => {
        const messageId = crypto.randomUUID();
        await events({ type: "thread.message.created", payload: { ...ids(input), messageId, role: "assistant" } });
        await events({ type: "thread.progress", payload: { ...ids(input), messageId, delta: "dở dang" } });
      },
      terminal: { type: "RUN_ERROR", code: "internal" },
    },
    {
      name: "the runtime throws mid-message",
      script: () => async (input, events) => {
        const messageId = crypto.randomUUID();
        await events({ type: "thread.message.created", payload: { ...ids(input), messageId, role: "assistant" } });
        await events({ type: "thread.progress", payload: { ...ids(input), messageId, delta: "trước lỗi" } });
        throw new Error("runtime failure");
      },
      terminal: { type: "RUN_ERROR", code: "internal" },
    },
    ...(["stop", "timeout", "shutdown"] as const).map((reason) => ({
      name: `stopped mid-message (${reason})`,
      script: (harness: AgentHarness): RuntimeScript => async (input, events) => {
        const messageId = crypto.randomUUID();
        await events({ type: "thread.message.created", payload: { ...ids(input), messageId, role: "assistant" } });
        await events({ type: "thread.progress", payload: { ...ids(input), messageId, delta: "đang viết" } });
        expect(harness.runs.stop({ ...ids(input), reason })).toBe("stopping");
        await events({ type: "run.cancelled", payload: { ...ids(input), message: "cancelled by user" } });
      },
      terminal: { type: "RUN_ERROR", code: { stop: "cancelled", timeout: "timeout", shutdown: "interrupted" }[reason] },
    })),
  ];

  for (const scenario of scriptedScenarios) {
    test(`scripted runtime: ${scenario.name}`, async () => {
      const scripted = scriptedRuntime();
      const at = await harnessOn(scripted.runtime);
      scripted.next(scenario.script(at.harness));
      const { terminal } = await conformingRun(at, { threadId: crypto.randomUUID(), messages: [userMessage("chào")] });
      expect(terminal).toMatchObject(scenario.terminal);
    });
  }
});

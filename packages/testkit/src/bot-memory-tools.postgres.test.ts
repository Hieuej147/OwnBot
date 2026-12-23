import { afterAll, beforeAll, describe, expect, onTestFinished, test, vi } from "vitest";
import { and, asc, eq } from "drizzle-orm";
import { BotMemoryChangedSchema } from "@ownbot/contracts";
import {
  type DatabaseHandle, botMemories, botMemoryChanges, createBotMemory, createDb, deleteUsersByIds, discardEndedRunMemoryChanges,
  events, stageBotMemoryChange, updateBotMemory,
} from "@ownbot/db";
import { framesOf } from "@ownbot/runner/executor/internal-runtime.ts";
import { seedBot } from "@ownbot/db/test-seed";
import { createAgentHarness, postRun, readSseEvents, runBody, seedActor } from "./harness.ts";
import { type ScriptedStep, type ScriptedTurns, scriptTurns } from "../fixtures/scripted-turns.ts";

/**
 * The bot's memory tools stage changes while the turn runs and apply them on completion. The
 * changes are logged on the thread. A failed turn leaves no changes, and the tools cannot edit
 * memories controlled by the person.
 */

const enabled = process.env.VERIFY_DATABASE === "1";
type ModelRequest = { messages: Array<{ role: string; content?: unknown; tool_call_id?: string }> };

const call = (id: string, name: string, args: unknown, afterFrame?: (index: number) => Promise<void>): ScriptedStep =>
  ({ response: { kind: "tool-calls", calls: [{ id, name, arguments: JSON.stringify(args) }], ...(afterFrame ? { afterFrame } : {}) } });
const answer = (text: string): ScriptedStep => ({ response: { kind: "stream", chunks: [text] } });

describe.skipIf(!enabled)("a bot's memory tools", () => {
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
    return { emulator, harness, userId, botId: bot.id, threadId: crypto.randomUUID() };
  }
  type Setup = Awaited<ReturnType<typeof setup>>;

  async function say(at: Setup, text: string): Promise<string> {
    const runId = crypto.randomUUID();
    const response = await postRun(at.harness.app, { userId: at.userId, body: runBody({ threadId: at.threadId, runId, messages: [{ id: crypto.randomUUID(), role: "user", content: text }] }) });
    expect(response.status).toBe(200);
    await readSseEvents(response);
    return runId;
  }
  const toolResult = (emulator: ScriptedTurns, toolCallId: string): string => {
    for (const request of emulator.requests) {
      const message = (request.body as ModelRequest).messages.find((entry) => entry.role === "tool" && entry.tool_call_id === toolCallId);
      if (message) return String(message.content);
    }
    throw new Error(`no result for ${toolCallId}`);
  };
  const memoriesOf = (botId: string) => observer.db.select().from(botMemories).where(eq(botMemories.botId, botId));
  const heldOf = (runId: string) => observer.db.select().from(botMemoryChanges).where(eq(botMemoryChanges.runId, runId));
  async function memoryEvents(threadId: string) {
    const rows = await observer.db.select().from(events)
      .where(and(eq(events.threadId, threadId), eq(events.type, "CUSTOM"))).orderBy(asc(events.seq));
    return rows.flatMap((row) => {
      const payload = row.payload as { name?: string; value?: unknown };
      return payload.name === "memory.changed" ? [{ runId: row.runId, value: BotMemoryChangedSchema.parse(payload.value) }] : [];
    });
  }

  test("a fact the bot remembers is held during the turn, found by its own search, and saved when the turn completes", async () => {
    const midTurn: { stored: number; held: number }[] = [];
    let at: Setup;
    const steps: ScriptedStep[] = [
      call("r1", "remember", { text: "Người dùng thích câu trả lời ngắn" }),
      call("s1", "search_memories", { query: "ngắn" }, async (index) => {
        if (index === 0) midTurn.push({ stored: (await memoriesOf(at.botId)).length, held: (await observer.db.select().from(botMemoryChanges).where(eq(botMemoryChanges.botId, at.botId))).length });
      }),
      answer("Đã nhớ."),
    ];
    at = await setup(steps);
    const runId = await say(at, "Nhớ giúp tôi: tôi thích câu trả lời ngắn");
    expect(midTurn).toEqual([{ stored: 0, held: 1 }]);
    const saved = JSON.parse(toolResult(at.emulator, "r1")) as { memoryId: string; inclusion: string };
    expect(saved.inclusion).toBe("essential");
    expect(toolResult(at.emulator, "s1")).toContain("Người dùng thích câu trả lời ngắn");

    expect(await memoriesOf(at.botId)).toEqual([expect.objectContaining({
      id: saved.memoryId, text: "Người dùng thích câu trả lời ngắn", origin: "automatic", inclusion: "essential", userControlled: false,
      sourceThreadId: at.threadId, sourceRunId: runId, sourceToolCallId: "r1",
    })]);
    expect(await heldOf(runId)).toEqual([]);
    expect(await memoryEvents(at.threadId)).toEqual([{ runId: null, value: { runId, changes: [{ action: "added", memoryId: saved.memoryId, text: "Người dùng thích câu trả lời ngắn" }] } }]);

    // A retried call holds nothing more; held changes of a run that has ended are swept away.
    const scope = { userId: at.userId, botId: at.botId, threadId: at.threadId, runId, toolCallId: "late" };
    expect((await stageBotMemoryChange(observer.db, { ...scope, request: { action: "add", text: "Late fact" } })).status).toBe("applied");
    expect((await stageBotMemoryChange(observer.db, { ...scope, request: { action: "add", text: "Another late fact" } })).status).toBe("replayed");
    expect(await heldOf(runId)).toHaveLength(1);
    expect(await discardEndedRunMemoryChanges(observer.db)).toBeGreaterThanOrEqual(1);
    expect(await heldOf(runId)).toEqual([]);
  });

  test("a turn that fails leaves the bot's memory as it was", async () => {
    const at = await setup([
      call("r2", "remember", { text: "Dự án dùng pnpm" }),
      { response: { kind: "error", status: 400, message: "the provider refused" } },
    ]);
    const runId = await say(at, "Nhớ là dự án dùng pnpm");
    expect(toolResult(at.emulator, "r2")).toContain("memoryId");
    expect(await memoriesOf(at.botId)).toEqual([]);
    expect(await heldOf(runId)).toEqual([]);
    expect(await memoryEvents(at.threadId)).toEqual([]);
  });

  test("the person's memories are theirs; the bot forgets its own; a full memory names the bot's own to make room", async () => {
    const steps: ScriptedStep[] = [];
    const at = await setup(steps);
    const person = await createBotMemory(observer.db, { userId: at.userId, botId: at.botId, text: "Tên tôi là Hiếu" });
    if (person.status !== "saved") throw new Error("seed");
    steps.push(
      call("f1", "tool_call", { id: "forget_memory", arguments: { memoryId: person.memory.id } }),
      call("e1", "remember", { memoryId: person.memory.id, text: "Tên tôi là Lan" }),
      call("r3", "remember", { text: "Uses pnpm", inclusion: "searchable", site: "https://www.pnpm.io/docs" }),
      answer("OK"),
    );
    await say(at, "Remember that the project uses pnpm");
    expect(toolResult(at.emulator, "f1")).toContain("only they can change it");
    expect(toolResult(at.emulator, "e1")).toContain("only they can change it");
    const own = (await memoriesOf(at.botId)).find((row) => row.text === "Uses pnpm")!;
    expect(own).toMatchObject({ inclusion: "searchable", site: "pnpm.io", origin: "automatic" });

    steps.push(call("f2", "tool_call", { id: "forget_memory", arguments: { memoryId: own.id } }), answer("Forgotten"));
    const forgetRun = await say(at, "Forget that the project uses pnpm");
    expect((await memoriesOf(at.botId)).map((row) => row.text)).toEqual(["Tên tôi là Hiếu"]);
    expect((await memoryEvents(at.threadId)).at(-1)).toEqual({ runId: null, value: { runId: forgetRun, changes: [{ action: "forgotten", memoryId: own.id, text: "Uses pnpm" }] } });

    for (let index = 0; index < 63; index += 1) await createBotMemory(observer.db, { userId: at.userId, botId: at.botId, text: `Fact ${index}`, inclusion: "searchable" });
    steps.push(call("r4", "remember", { text: "One too many" }), answer("Full"));
    await say(at, "Remember one more thing");
    expect(toolResult(at.emulator, "r4")).toContain("Your memory is full (64 memories)");
  });

  test("the person's edit made during the turn wins over the bot's edit of the same memory", async () => {
    const steps: ScriptedStep[] = [];
    const at = await setup(steps);
    steps.push(call("r5", "remember", { text: "Họp lúc 9 giờ" }), answer("OK"));
    await say(at, "Nhớ: họp lúc 9 giờ");
    const [memory] = await memoriesOf(at.botId);
    steps.push(
      call("e2", "remember", { memoryId: memory!.id, text: "Họp lúc 10 giờ" }),
      call("s2", "search_memories", { query: "họp" }, async (index) => {
        if (index === 0) await updateBotMemory(observer.db, { userId: at.userId, botId: at.botId, memoryId: memory!.id, text: "Họp lúc 8 giờ" });
      }),
      answer("OK"),
    );
    await say(at, "Đổi giờ họp thành 10 giờ");
    expect(await memoriesOf(at.botId)).toEqual([expect.objectContaining({ id: memory!.id, text: "Họp lúc 8 giờ", userControlled: true })]);
    expect((await memoryEvents(at.threadId)).map((event) => event.value.changes[0]!.action)).toEqual(["added"]);
  });
});

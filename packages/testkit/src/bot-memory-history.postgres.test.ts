import { afterAll, describe, expect, onTestFinished, test, vi } from "vitest";
import { ThreadHistoryResponseSchema } from "@ownbot/contracts";
import { deleteUsersByIds, insertEvents } from "@ownbot/db";
import { framesOf } from "@ownbot/runner/executor/internal-runtime.ts";
import { seedBot } from "@ownbot/db/test-seed";
import { createAgentHarness, getMessages, postRun, readSseEvents, runBody, seedActor } from "./harness.ts";
import { type ScriptedTurns, scriptTurns } from "../fixtures/scripted-turns.ts";

/**
 * The "Memory changed" line: the thread history carries what each completed turn
 * changed in the bot's memory, with the turn's run id, so the chat shows it under that answer.
 */

const enabled = process.env.VERIFY_DATABASE === "1";

describe.skipIf(!enabled)("memory changes in the thread history", () => {
  const actors: string[] = [];
  const emulators: ScriptedTurns[] = [];
  afterAll(async () => {
    for (const emulator of emulators) await emulator.stop();
  });

  test("a turn that remembers a fact lists it under its answer; another person's thread is not readable", async () => {
    vi.stubEnv("TOOL_POLICY_MODE", "always_allow");
    onTestFinished(() => { vi.unstubAllEnvs(); });
    const emulator = scriptTurns([
      { response: { kind: "tool-calls", calls: [{ id: "r1", name: "remember", arguments: JSON.stringify({ text: "Thích trà xanh" }) }] } },
      { response: { kind: "stream", chunks: ["Đã nhớ."] } },
    ]);
    emulators.push(emulator);
    const harness = createAgentHarness({ runtime: framesOf(emulator.runtime({ model: "emulator", timeoutMs: 5000 })) });
    onTestFinished(async () => {
      await deleteUsersByIds(harness.db, actors);
      await harness.close();
    });
    const userId = await seedActor(harness.db);
    const stranger = await seedActor(harness.db);
    actors.push(userId, stranger);
    await seedBot(harness.db, { userId });
    const threadId = crypto.randomUUID();
    const runId = crypto.randomUUID();
    const response = await postRun(harness.app, { userId, body: runBody({ threadId, runId, messages: [{ id: crypto.randomUUID(), role: "user", content: "Nhớ: tôi thích trà xanh" }] }) });
    expect(response.status).toBe(200);
    await readSseEvents(response);
    // A routine-like thread event with another name is not a memory change.
    await harness.db.transaction((tx) => insertEvents(tx, { threadId, events: [{ type: "CUSTOM", payload: { type: "CUSTOM", name: "something.else", value: { runId } } }] }));

    const history = ThreadHistoryResponseSchema.parse(await (await getMessages(harness.app, { userId, threadId })).json());
    expect(history.memoryChanges).toEqual([{
      seq: expect.any(Number), createdAt: expect.any(String), runId,
      changes: [{ action: "added", memoryId: expect.any(String), text: "Thích trà xanh" }],
    }]);
    expect(history.messages.some((message) => message.runId === runId && message.role === "assistant" && message.content === "Đã nhớ.")).toBe(true);

    expect((await getMessages(harness.app, { userId: stranger, threadId })).status).toBe(404);
  });

  test("a thread with no memory changes has no memoryChanges field", async () => {
    const emulator = scriptTurns([{ response: { kind: "stream", chunks: ["Hi"] } }]);
    emulators.push(emulator);
    const harness = createAgentHarness({ runtime: framesOf(emulator.runtime({ model: "emulator", timeoutMs: 5000 })) });
    onTestFinished(async () => {
      await deleteUsersByIds(harness.db, actors);
      await harness.close();
    });
    const userId = await seedActor(harness.db);
    actors.push(userId);
    await seedBot(harness.db, { userId });
    const threadId = crypto.randomUUID();
    await readSseEvents(await postRun(harness.app, { userId, body: runBody({ threadId, runId: crypto.randomUUID(), messages: [{ id: crypto.randomUUID(), role: "user", content: "Hello" }] }) }));
    const body = await (await getMessages(harness.app, { userId, threadId })).json() as Record<string, unknown>;
    expect(body).not.toHaveProperty("memoryChanges");
  });
});

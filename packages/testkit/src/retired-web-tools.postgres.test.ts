import { afterAll, beforeAll, describe, expect, onTestFinished, test } from "vitest";
import type { BaseEvent } from "@ag-ui/core";
import { type DatabaseHandle, createDb, deleteUsersByIds, loadPolicy } from "@ownbot/db";
import { framesOf } from "@ownbot/runner/executor/internal-runtime.ts";
import { createAgentHarness, postRun, readSseEvents, runBody, seedActor } from "./harness.ts";
import { type ScriptedTurns, scriptTurns } from "../fixtures/scripted-turns.ts";

const enabled = process.env.VERIFY_DATABASE === "1";
type Finished = BaseEvent & { outcome?: { type: string } };

describe.skipIf(!enabled)("retired built-in web tools", () => {
  let observer: DatabaseHandle;
  const actors: string[] = [];
  const emulators: ScriptedTurns[] = [];

  beforeAll(() => {
    observer = createDb();
  });

  afterAll(async () => {
    await deleteUsersByIds(observer.db, actors);
    for (const emulator of emulators) await emulator.stop();
    await observer.close();
  });

  const toolResult = (frames: BaseEvent[]) =>
    (frames.find((frame) => frame.type === "TOOL_CALL_RESULT") as (BaseEvent & { content: string }) | undefined)?.content;

  test.each([
    { name: "fetch_url", input: { url: "https://example.com/page" } },
    { name: "web_search", input: { query: "Current facts" } },
  ])("the default server registry does not expose or execute the retired $name tool", async ({ name, input }) => {
    const emulator = scriptTurns([
      { response: { kind: "tool-calls", text: [], calls: [{ id: "call_web", name, arguments: JSON.stringify(input) }] } },
      { response: { kind: "stream", chunks: ["Done."] } },
    ]);
    emulators.push(emulator);
    const harness = createAgentHarness({
      runtime: framesOf(
        emulator.runtime({ model: "emulator", timeoutMs: 5000 }),
      ),
    });
    onTestFinished(() => harness.close());
    const userId = await seedActor(harness.db);
    actors.push(userId);
    const response = await postRun(harness.app, {
      userId,
      body: runBody({ threadId: crypto.randomUUID(), messages: [{ id: crypto.randomUUID(), role: "user", content: "x" }] }),
    });
    const frames = await readSseEvents(response);
    expect(frames.some((frame) => frame.type === "RUN_ERROR")).toBe(false);
    expect((frames.at(-1) as Finished).outcome?.type).not.toBe("interrupt");
    expect(emulator.requests[0]?.body).not.toMatchObject({
      tools: expect.arrayContaining([expect.objectContaining({ function: expect.objectContaining({ name }) })]),
    });
    expect(toolResult(frames)).toContain("unknown tool");
  });

  test.each(["fetch_url", "web_search"])("a new user has no default rule on %s", async (name) => {
    const userId = await seedActor(observer.db);
    actors.push(userId);
    const bot = await observer.db.query.bots.findFirst({ where: (bots, { eq }) => eq(bots.userId, userId) });
    const policy = await loadPolicy(observer.db, { userId, botId: bot!.id });
    expect(policy.personalRules.filter((rule) => JSON.stringify(rule.match).includes(name))).toEqual([]);
  });
});

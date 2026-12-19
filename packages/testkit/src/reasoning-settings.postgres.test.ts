import type { BaseEvent } from "@ag-ui/core";
import { afterEach, describe, expect, test } from "vitest";
import { type ThinkingLevel } from "@ownbot/contracts";
import { readMessageContent } from "@ownbot/core";
import { createSchedule, deleteUsersByIds, getBotForUser, getLatestRunForThread, loadMessages, loadThreadEvents, updateBot } from "@ownbot/db";
import { type AgentRuntime, type RunInput } from "@ownbot/runner/executor/agent-runtime.ts";
import { parseRemoteAgentSettings } from "@ownbot/runner/env.ts";
import { createScheduleWorker } from "./legacy-schedule-worker.ts";
import { startAgUiEmulator } from "./agui-emulator.ts";
import { createAgentHarness, postRun, readSseEvents, runBody, seedActor, asUser } from "./harness.ts";
import { seedBot } from "@ownbot/db/test-seed";

describe.skipIf(process.env.VERIFY_DATABASE !== "1")("bot reasoning settings", () => {
  const cleanup: Array<() => Promise<void>> = [];
  afterEach(async () => { for (const close of cleanup.splice(0).reverse()) await close(); });
  async function setup(options: Parameters<typeof createAgentHarness>[0] = {}) {
    const harness = createAgentHarness(options);
    const userId = await seedActor(harness.db);
    cleanup.push(async () => { await harness.runs.drain(); await deleteUsersByIds(harness.db, [userId]); await harness.close(); });
    return { harness, userId };
  }

  test("API defaults, validates settings, permits reset and refuses another user", async () => {
    const { harness, userId } = await setup();
    const bot = await seedBot(harness.db, { userId });
    expect(bot).toMatchObject({ thinkingLevel: null, reasoningDisplay: "on" });
    const patch = (body: unknown, actor = userId) => harness.app.request(`/api/bots/${bot.id}`, { method: "PATCH", headers: { ...asUser(actor), "content-type": "application/json" }, body: JSON.stringify(body) });
    const saved = await patch({ thinkingLevel: "high", reasoningDisplay: "off" });
    expect(saved.status).toBe(200);
    expect(await saved.json()).toMatchObject({ bot: { thinkingLevel: "high", reasoningDisplay: "off" } });
    for (const body of [{ thinkingLevel: "extreme" }, { reasoningDisplay: "summary" }, { reasoningDisplay: null }]) expect((await patch(body)).status).toBe(400);
    expect((await patch({ thinkingLevel: null, reasoningDisplay: "on" })).status).toBe(200);
    const other = await seedActor(harness.db);
    cleanup.push(() => deleteUsersByIds(harness.db, [other]).then(() => {}));
    expect((await patch({ reasoningDisplay: "off" }, other)).status).toBe(404);
    expect(await getBotForUser(harness.db, { userId, botId: bot.id })).toMatchObject({ thinkingLevel: null, reasoningDisplay: "on" });
  });

  test("a remote bot refuses a thinking level; switching to remote clears the stored one", async () => {
    const origin = "https://agent.example";
    const { harness, userId } = await setup({ remoteAgents: parseRemoteAgentSettings({}) });
    const request = (method: string, path: string, body: unknown) => harness.app.request(`/api/bots${path}`, { method, headers: { ...asUser(userId), "content-type": "application/json" }, body: JSON.stringify(body) });
    const remote = { kind: "agui_remote", endpointUrl: `${origin}/agent` };
    const refused = await request("POST", "", { name: "Remote", runtime: remote, thinkingLevel: "high" });
    expect(refused.status).toBe(400);
    expect(await refused.json()).toMatchObject({ error: "invalid_body", issues: [{ path: "thinkingLevel" }] });
    const created = await request("POST", "", { name: "Remote", runtime: remote, thinkingLevel: null });
    expect(created.status).toBe(201);
    const remoteId = (await created.json() as { bot: { id: string } }).bot.id;
    expect((await request("PATCH", `/${remoteId}`, { thinkingLevel: "low" })).status).toBe(400);
    expect(await getBotForUser(harness.db, { userId, botId: remoteId })).toMatchObject({ thinkingLevel: null });

    const local = await request("POST", "", { name: "Local", thinkingLevel: "high" });
    const localId = (await local.json() as { bot: { id: string } }).bot.id;
    expect((await request("PATCH", `/${localId}`, { runtime: remote, thinkingLevel: "high" })).status).toBe(400);
    const switched = await request("PATCH", `/${localId}`, { runtime: remote });
    expect(switched.status).toBe(200);
    expect(await switched.json()).toMatchObject({ bot: { thinkingLevel: null, runtime: { kind: "agui_remote" } } });
  });

  test.each([false, true])("on/off uses the shared pipeline and keeps opaque continuity (remote=%s)", async (remote) => {
    const state = JSON.stringify({ signature: "opaque-continuity" });
    const frames = [
      { type: "REASONING_START", messageId: "r" },
      { type: "REASONING_MESSAGE_START", messageId: "r", role: "reasoning" },
      { type: "REASONING_MESSAGE_CONTENT", messageId: "r", delta: "private-thought" },
      { type: "REASONING_MESSAGE_END", messageId: "r" },
      { type: "REASONING_END", messageId: "r" },
      { type: "TOOL_CALL_START", toolCallId: "c", toolCallName: "worker" },
      { type: "TOOL_CALL_END", toolCallId: "c" },
      { type: "REASONING_ENCRYPTED_VALUE", subtype: "tool-call", entityId: "c", encryptedValue: state,
        metadata: { ownbot: { source: { kind: "local", provider: "openai-compatible", baseOrigin: "https://provider.example", model: "emulator" } } } },
    ];
    const runtime: AgentRuntime = { async run(input, emit) {
      if (!remote) expect(input.thinkingLevel).toBe("high");
      for (const frame of frames) await emit(frame as BaseEvent);
      await emit({ type: "RUN_FINISHED", threadId: input.threadId, runId: input.runId } as BaseEvent);
    } };
    let options: Parameters<typeof createAgentHarness>[0] = { runtime };
    let emulator: Awaited<ReturnType<typeof startAgUiEmulator>> | undefined;
    if (remote) {
      emulator = await startAgUiEmulator({ kind: "replay", frames: [{ type: "RUN_STARTED", threadId: "t", runId: "r" }, ...frames, { type: "RUN_FINISHED", threadId: "t", runId: "r" }] });
      cleanup.push(() => emulator!.stop());
      options = { remoteAgents: parseRemoteAgentSettings({ REMOTE_AGENT_PRIVATE_ORIGINS: emulator.origin }) };
    }
    const { harness, userId } = await setup(options);
    const bot = await seedBot(harness.db, { userId });
    if (remote) await updateBot(harness.db, { botId: bot.id, userId, fields: { runtimeKind: "agui_remote", runtimeEndpointUrl: emulator!.url } });
    for (const display of ["off", "on"] as const) {
      await updateBot(harness.db, { botId: bot.id, userId, fields: { reasoningDisplay: display, thinkingLevel: "high" } });
      const threadId = crypto.randomUUID();
      const live = await readSseEvents(await postRun(harness.app, { userId, botId: bot.id, body: runBody({ threadId, messages: [{ id: crypto.randomUUID(), role: "user", content: "hi" }] }) }));
      await harness.runs.drain();
      expect(live.at(-1)?.type).toBe("RUN_FINISHED");
      const log = await loadThreadEvents(harness.db, { userId, threadId });
      const rows = await loadMessages(harness.db, { userId, threadId });
      const visible = (f: { type: string }) => f.type.startsWith("REASONING_") && f.type !== "REASONING_ENCRYPTED_VALUE";
      expect(live.some(visible)).toBe(display === "on");
      expect(log.some(visible)).toBe(display === "on");
      expect(rows.some((r) => r.role === "reasoning")).toBe(display === "on");
      expect(readMessageContent(rows.find((r) => r.role === "assistant")?.content).providerState?.[0]?.value).toBe(state);
      if (display === "off") expect(JSON.stringify(log)).not.toContain("private-thought");
      if (remote) {
        // OwnBot's own object: the A2UI catalog it renders, never the provider state.
        expect(emulator!.requests.at(-1)?.body?.forwardedProps).toEqual({ ownbot: { conversationId: expect.any(String), purpose: "chat" }, a2uiClientCapabilities: { supportedCatalogIds: ["urn:ownbot:a2ui:chat"] } });
      }
    }
  });

  test.each([
    ["off", "cancel"], ["on", "cancel"], ["off", "refuse"], ["on", "refuse"],
  ] as const)("display %s: a run ended by %s mid-reasoning closes only what was stored", async (display, ending) => {
    const holder: { harness?: ReturnType<typeof createAgentHarness> } = {};
    const runtime: AgentRuntime = { async run(input, emit) {
      await emit({ type: "REASONING_START", messageId: "r" } as BaseEvent);
      await emit({ type: "REASONING_MESSAGE_START", messageId: "r", role: "reasoning" } as BaseEvent);
      await emit({ type: "REASONING_MESSAGE_CONTENT", messageId: "r", delta: "private-thought" } as BaseEvent);
      if (ending === "cancel") {
        expect(holder.harness!.runs.stop({ threadId: input.threadId, runId: input.runId, reason: "stop" })).toBe("stopping");
        await emit({ type: "RUN_ERROR", code: "cancelled", message: "cancelled" } as BaseEvent);
        return;
      }
      // A second open message in the same scope: out of order, display on or off.
      await emit({ type: "REASONING_MESSAGE_START", messageId: "second", role: "reasoning" } as BaseEvent);
      await emit({ type: "RUN_FINISHED", threadId: input.threadId, runId: input.runId } as BaseEvent);
    } };
    const { harness, userId } = await setup({ runtime });
    holder.harness = harness;
    const bot = await seedBot(harness.db, { userId });
    await updateBot(harness.db, { botId: bot.id, userId, fields: { reasoningDisplay: display } });
    const threadId = crypto.randomUUID();
    const live = await readSseEvents(await postRun(harness.app, { userId, botId: bot.id, body: runBody({ threadId, messages: [{ id: crypto.randomUUID(), role: "user", content: "hi" }] }) }));
    await harness.runs.drain();
    expect(live.at(-1)).toMatchObject({ type: "RUN_ERROR", ...(ending === "cancel" ? { code: "cancelled" } : {}) });
    expect((await getLatestRunForThread(harness.db, { threadId }))?.status).toBe(ending === "cancel" ? "cancelled" : "failed");
    const log = await loadThreadEvents(harness.db, { userId, threadId });
    const rows = await loadMessages(harness.db, { userId, threadId });
    const reasoningTypes = (frames: ReadonlyArray<{ type: string }>) => frames.filter((f) => f.type.startsWith("REASONING_")).map((f) => f.type);
    if (display === "off") {
      expect(reasoningTypes(live)).toEqual([]);
      expect(reasoningTypes(log)).toEqual([]);
      expect(rows.some((r) => r.role === "reasoning")).toBe(false);
      expect(JSON.stringify(log)).not.toContain("private-thought");
      return;
    }
    const closed = ["REASONING_START", "REASONING_MESSAGE_START", "REASONING_MESSAGE_CONTENT", "REASONING_MESSAGE_END", "REASONING_END"];
    expect(reasoningTypes(log)).toEqual(closed);
    expect(reasoningTypes(live)).toEqual(closed);
    expect(log.find((f) => f.type === "REASONING_MESSAGE_END")?.payload).toMatchObject({ metadata: { ownbot: { interrupted: true } } });
    expect(rows.filter((r) => r.role === "reasoning").map((r) => readMessageContent(r.content))).toEqual([expect.objectContaining({ text: "private-thought", reasoning: expect.objectContaining({ interrupted: true }) })]);
  });

  test.each([
    { botLevel: "low", routineLevel: "high", expected: "high" },
    { botLevel: "low", routineLevel: null, expected: "low" },
    { botLevel: null, routineLevel: null, expected: undefined },
    { botLevel: "high", routineLevel: "none", expected: "none" },
  ] as Array<{ botLevel: ThinkingLevel | null; routineLevel: ThinkingLevel | null; expected?: ThinkingLevel }>)("routine > bot > provider ($botLevel/$routineLevel)", async ({ botLevel, routineLevel, expected }) => {
    const received: RunInput[] = [];
    const runtime: AgentRuntime = { async run(input, emit) {
      received.push(input);
      await emit({ type: "RUN_FINISHED", threadId: input.threadId, runId: input.runId } as BaseEvent);
    } };
    const { harness, userId } = await setup({ runtime });
    const bot = await seedBot(harness.db, { userId });
    await updateBot(harness.db, { botId: bot.id, userId, fields: { thinkingLevel: botLevel } });
    await readSseEvents(await postRun(harness.app, { userId, botId: bot.id, body: runBody({ threadId: crypto.randomUUID(), messages: [{ id: crypto.randomUUID(), role: "user", content: "hi" }] }) }));
    expect(received[0]?.thinkingLevel).toBe(botLevel ?? undefined);
    const now = new Date(Math.floor(Date.now() / 300000) * 300000 + 120000);
    const schedule = await createSchedule(harness.db, { userId, botId: bot.id, cron: "*/5 * * * *", timezone: "UTC", prompt: "check", nextRunAt: new Date(now.getTime() - 120000), thinkingLevel: routineLevel });
    expect(typeof schedule).toBe("object");
    await createScheduleWorker({ db: harness.db, runs: harness.runs, runtime }, { now: () => now, userIds: [userId] }).sweep();
    await harness.runs.drain();
    expect(received).toHaveLength(2);
    expect(received[1]?.thinkingLevel).toBe(expected);
  });
});

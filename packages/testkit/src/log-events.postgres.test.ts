import { recoverAtStartup } from "./legacy-recovery.ts";
import { afterAll, afterEach, beforeAll, beforeEach, describe, expect, test } from "vitest";
import { migrate } from "drizzle-orm/postgres-js/migrator";
import {
  createRun,
  createThread,
  deleteUsersByIds,
  insertPolicyRule,
  messages,
  recordEffect,
} from "@ownbot/db";
import { type ScratchDatabase, createScratchDatabase, migrationsFolder } from "@ownbot/db/migration-test-db";
import { type LogCapture, captureLogs } from "@ownbot/runner/logging/memory-sink.ts";
import { type RemoteAgentSettings, parseRemoteAgentSettings } from "@ownbot/runner/env.ts";
import { type AgUiEmulator, startAgUiEmulator } from "./agui-emulator.ts";
import { type AgentHarness, createAgentHarness, postRun, readSseEvents, runBody, seedActor, asUser } from "./harness.ts";
import { seedBot } from "@ownbot/db/test-seed";

/**
 * Characterization of the server's log lines that need a database: every
 * remote.run_failed kind, remote.frames_dropped, run.refused, and the startup lines. Exact event
 * names and fields; a sentinel in what a remote agent sends.
 */

const enabled = process.env.VERIFY_DATABASE === "1";
const SENTINEL = "SENTINEL-remote-message sk-or-v1-SENTINELKEY0123456789";

function settingsFor(origin: string): RemoteAgentSettings {
  return parseRemoteAgentSettings({
    REMOTE_AGENT_PRIVATE_ORIGINS: origin,
    REMOTE_AGENT_IDLE_TIMEOUT_MS: "2000",
  });
}

describe.skipIf(!enabled)("log lines of remote runs (Postgres, emulator)", () => {
  let emulator: AgUiEmulator;
  let harness: AgentHarness;
  let logs: LogCapture;
  const actors: string[] = [];

  beforeAll(async () => {
    emulator = await startAgUiEmulator();
    harness = createAgentHarness({ remoteAgents: settingsFor(emulator.origin), titleThread: async () => {} });
  });

  afterAll(async () => {
    await harness?.close();
    await emulator?.stop();
    if (harness) await deleteUsersByIds(harness.db, actors).catch(() => {});
  });

  beforeEach(() => {
    logs = captureLogs();
  });

  afterEach(() => {
    logs.restore();
  });

  async function remoteBot(on: AgentHarness = harness): Promise<{ userId: string; botId: string }> {
    const userId = await seedActor(harness.db);
    actors.push(userId);
    const response = await on.app.request("/api/bots", {
      method: "POST",
      headers: { "content-type": "application/json", ...asUser(userId) },
      body: JSON.stringify({ name: "Remote", runtime: { kind: "agui_remote", endpointUrl: emulator.url } }),
    });
    expect(response.status).toBe(201);
    return { userId, botId: ((await response.json()) as { bot: { id: string } }).bot.id };
  }

  async function run(at: { userId: string; botId: string }, on: AgentHarness = harness) {
    const threadId = crypto.randomUUID();
    const runId = crypto.randomUUID();
    const response = await postRun(on.app, {
      userId: at.userId,
      botId: at.botId,
      body: runBody({ threadId, runId, messages: [{ id: crypto.randomUUID(), role: "user", content: "Xin chào" }] }),
    });
    expect(response.status).toBe(200);
    const frames = await readSseEvents(response);
    await on.runs.drain();
    return { threadId, runId, frames };
  }

  const remoteEvents = () => logs.events.filter((entry) => String(entry.event).startsWith("remote."));

  test("endpoint refused by the static rules", async () => {
    const at = await remoteBot();
    const closed = createAgentHarness({ remoteAgents: parseRemoteAgentSettings({}), titleThread: async () => {} });
    try {
      const { threadId, runId } = await run(at, closed);
      expect(remoteEvents()).toEqual([{ event: "remote.run_failed", threadId, runId, failure: "endpoint_address_not_allowed" }]);
    } finally {
      await closed.close();
    }
  });

  test("dial refused by the policy", async () => {
    const at = await remoteBot();
    await insertPolicyRule(harness.db, { ...at, effect: "deny", match: { tools: ["remote_agent"] } });
    const { threadId, runId } = await run(at);
    expect(remoteEvents()).toEqual([{ event: "remote.run_failed", threadId, runId, failure: "dial_refused" }]);
  });

  test("transport: an unexpected status", async () => {
    const at = await remoteBot();
    emulator.respondWith({ kind: "status", status: 500, contentType: "text/plain", body: SENTINEL });
    const { threadId, runId } = await run(at);
    expect(remoteEvents()).toEqual([{ event: "remote.run_failed", threadId, runId, failure: "unexpected_response", status: 500 }]);
    expect(logs.output()).not.toContain("SENTINEL");
  });

  test("stream: an event that is not JSON", async () => {
    const at = await remoteBot();
    emulator.respondWith({ kind: "raw", body: [`data: ${SENTINEL}\n\n`] });
    const { threadId, runId } = await run(at);
    expect(remoteEvents()).toEqual([{ event: "remote.run_failed", threadId, runId, failure: "invalid_json" }]);
    expect(logs.output()).not.toContain("SENTINEL");
  });

  test.each([["model_rate_limited", "model_rate_limited"], ["E_REMOTE", undefined]])("remote_error %s: only a known code is logged, the remote's message never", async (code, remoteCode) => {
    const at = await remoteBot();
    emulator.respondWith({
      kind: "replay",
      frames: [{ type: "RUN_STARTED", threadId: "t", runId: "r" }, { type: "RUN_ERROR", message: SENTINEL, code }],
    });
    const { threadId, runId } = await run(at);
    expect(remoteEvents()).toEqual([{ event: "remote.run_failed", threadId, runId, failure: "remote_error", ...(remoteCode ? { remoteCode } : {}) }]);
    expect(logs.output()).not.toContain("SENTINEL");
  });

  test("remote_error without a code: no remoteCode", async () => {
    const at = await remoteBot();
    emulator.respondWith({
      kind: "replay",
      frames: [{ type: "RUN_STARTED", threadId: "t", runId: "r" }, { type: "RUN_ERROR", message: SENTINEL }],
    });
    const { threadId, runId } = await run(at);
    expect(remoteEvents()).toEqual([{ event: "remote.run_failed", threadId, runId, failure: "remote_error" }]);
    expect(logs.output()).not.toContain("SENTINEL");
  });

  test("no_terminal: the stream ended without a terminal", async () => {
    const at = await remoteBot();
    emulator.respondWith({ kind: "replay", frames: [{ type: "RUN_STARTED", threadId: "t", runId: "r" }] });
    const { threadId, runId } = await run(at);
    expect(remoteEvents()).toEqual([{ event: "remote.run_failed", threadId, runId, failure: "no_terminal" }]);
  });

  test("remote.frames_dropped: counts by type only, never what the frames held", async () => {
    const at = await remoteBot();
    emulator.respondWith({
      kind: "replay",
      frames: [
        { type: "RUN_STARTED", threadId: "t", runId: "r" },
        { type: "CUSTOM", name: "note", value: SENTINEL },
        { type: "CUSTOM", name: "note", value: SENTINEL },
        { type: "STATE_SNAPSHOT", snapshot: { secret: SENTINEL } },
        { type: "RUN_FINISHED", threadId: "t", runId: "r" },
      ],
    });
    const { threadId, runId, frames } = await run(at);
    expect(frames.at(-1)?.type).toBe("RUN_FINISHED");
    expect(remoteEvents()).toEqual([
      { event: "remote.frames_dropped", threadId, runId, dropped: { CUSTOM: 2, STATE_SNAPSHOT: 1 } },
    ]);
    expect(logs.output()).not.toContain("SENTINEL");
  });

  test("run.refused: an answer to an interrupt the thread does not have", async () => {
    const userId = await seedActor(harness.db);
    actors.push(userId);
    const threadId = crypto.randomUUID();
    const first = await postRun(harness.app, {
      userId,
      body: runBody({ threadId, messages: [{ id: crypto.randomUUID(), role: "user", content: "Xin chào" }] }),
    });
    expect((await readSseEvents(first)).at(-1)?.type).toBe("RUN_FINISHED");
    await harness.runs.drain();
    const runId = crypto.randomUUID();
    const response = await postRun(harness.app, {
      userId,
      body: runBody({ threadId, runId, messages: [], resume: [{ interruptId: crypto.randomUUID(), status: "cancelled" }] }),
    });
    expect(await response.json()).toEqual({ error: "unknown_interrupt" });
    // The run's own line, then the HTTP layer's: the refused request, by route pattern and code.
    expect(logs.events).toEqual([
      { event: "run.refused", threadId, runId, reason: "unknown_interrupt" },
      expect.objectContaining({ event: "http.request_refused", method: "POST", status: 400, code: "unknown_interrupt" }),
    ]);
  });
});

describe.skipIf(!enabled)("log lines at startup (Postgres, scratch database)", () => {
  let scratch: ScratchDatabase;
  let logs: LogCapture;

  beforeAll(async () => {
    // The sweeps touch every row of the database: not the shared test one.
    scratch = await createScratchDatabase();
    await migrate(scratch.handle.db, { migrationsFolder });
  });

  afterAll(async () => {
    await scratch?.drop();
  });

  beforeEach(() => {
    logs = captureLogs();
  });

  afterEach(() => {
    logs.restore();
  });

  test("effects.marked_uncertain and runs.settled_orphans; then nothing", async () => {
    const { db } = scratch.handle;
    const userId = await seedActor(db);
    const bot = await seedBot(db, { userId });
    const thread = await createThread(db, { userId, botId: bot.id });
    const run = await createRun(db, { threadId: thread.id, status: "running" });
    await db.insert(messages).values({ threadId: thread.id, id: `a1-${run.id}`, role: "assistant", content: { text: "" }, runId: run.id });
    await recordEffect(db, {
      userId,
      botId: bot.id,
      threadId: thread.id,
      runId: run.id,
      toolCallId: "call-1",
      tool: "rename_thread",
      intent: "write",
      argsFingerprint: "a".repeat(64),
      status: "executing",
      decidedAuditId: crypto.randomUUID(),
    });

    await recoverAtStartup(db);
    expect(logs.events).toEqual([
      { event: "effects.marked_uncertain", count: 1 },
      { event: "runs.settled_orphans", count: 1 },
    ]);

    await recoverAtStartup(db);
    expect(logs.events).toHaveLength(2);
  });
});

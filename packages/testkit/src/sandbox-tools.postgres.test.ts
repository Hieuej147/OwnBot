import { readFileSync } from "node:fs";
import { afterAll, beforeAll, describe, expect, onTestFinished, test } from "vitest";
import type { BaseEvent } from "@ag-ui/core";
import { and, asc, eq } from "drizzle-orm";
import { FakeSandboxProvider } from "@ownbot/adapters";
import {
  type DatabaseHandle,
  DEFAULT_POLICY_RULES,
  botComputers,
  claimBotComputer,
  checkpointBotComputerWorkspace,
  markBotComputerWorkspacePending,
  createDb,
  deleteUsersByIds,
  externalEffects,
  insertPolicyRule,
  bots,
  listAuditEvents,
  putBotSandboxEgress,
  putBotWebAccess,
  recordBotComputer,
} from "@ownbot/db";
import { migrationsFolder } from "@ownbot/db/migration-test-db";
import { framesOf } from "@ownbot/runner/executor/internal-runtime.ts";
import { sandboxLifecycle } from "@ownbot/runner/sandbox/from-env.ts";
import { createSandboxLifecycle } from "@ownbot/runner/sandbox/lifecycle.ts";
import { createToolRegistry } from "@ownbot/runner/tools/governed.ts";
import { toolRegistry } from "@ownbot/runner/tools/registry.ts";
import { createAgentHarness, postRun, readSseEvents, runBody, seedActor } from "./harness.ts";
import { type ScriptedTurns, type ScriptedStep, scriptTurns } from "../fixtures/scripted-turns.ts";

/**
 * The sandbox tools through the real executor, gateway and database, on the fake
 * provider (no Docker, never a host shell): default policy, the effect ledger, the
 * lifecycle row (fence, generation, busy, idle and orphan removal) and seeded defaults.
 */

const enabled = process.env.VERIFY_DATABASE === "1";
/** The operator ceiling of these tests (SANDBOX_EGRESS_ALLOWED_HOSTS). */
const CEILING: ReadonlySet<string> = new Set(["api.example.com"]);
type Finished = BaseEvent & { outcome?: { type: string; interrupts?: Array<{ id: string }> } };

describe.skipIf(!enabled)("sandbox tools", () => {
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

  const call = (name: string, args: unknown, id = `call_${name}`): ScriptedStep => ({
    response: { kind: "tool-calls", calls: [{ id, name, arguments: JSON.stringify(args) }] },
  });
  const answer: ScriptedStep = { response: { kind: "stream", chunks: ["done"] } };

  async function setup(steps: ScriptedStep[], command?: ConstructorParameters<typeof FakeSandboxProvider>[0]) {
    const emulator = scriptTurns(steps);
    emulators.push(emulator);
    const provider = new FakeSandboxProvider(command);
    // The harness's own database handle is created inside it: the lifecycle uses the observer's.
    const lifecycle = createSandboxLifecycle({ db: observer.db, provider, deployment: "test", egressCeiling: CEILING });
    const harness = createAgentHarness({
      toolRegistry: createToolRegistry({ sandbox: lifecycle }),
      runtime: framesOf(emulator.runtime({ model: "emulator", timeoutMs: 5000 })),
    });
    onTestFinished(() => harness.close());
    const userId = await seedActor(harness.db);
    actors.push(userId);
    const bot = await observer.db.query.bots.findFirst({ where: (bots, { eq: same }) => same(bots.userId, userId) });
    return { emulator, harness, provider, lifecycle, userId, botId: bot!.id, threadId: crypto.randomUUID() };
  }
  type Setup = Awaited<ReturnType<typeof setup>>;

  async function run(at: Setup, input: { text?: string; resume?: unknown[] }) {
    const response = await postRun(at.harness.app, {
      userId: at.userId,
      body: runBody({ threadId: at.threadId, messages: input.text ? [{ id: crypto.randomUUID(), role: "user", content: input.text }] : [], resume: input.resume }),
    });
    expect(response.status).toBe(200);
    return readSseEvents(response);
  }
  const result = (frames: BaseEvent[]) => (frames.find((frame) => frame.type === "TOOL_CALL_RESULT") as (BaseEvent & { content: string }) | undefined)?.content;
  const computerRow = async (at: Setup) =>
    (await observer.db.select().from(botComputers).where(and(eq(botComputers.userId, at.userId), eq(botComputers.botId, at.botId))))[0];

  test("run_command asks by default; nothing is provisioned or run before the approval, exactly once after", async () => {
    const at = await setup([call("run_command", { command: "echo hi" }), answer], async function* () {
      yield { type: "stdout", data: "hi\n" };
      yield { type: "exit", code: 0, timedOut: false, truncated: false, clean: true };
    });
    const asked = await run(at, { text: "chạy lệnh" });
    const interrupt = (asked.at(-1) as Finished).outcome!.interrupts![0]!;
    expect(at.provider.calls).toEqual([]);
    expect(await computerRow(at)).toBeUndefined();

    const frames = await run(at, { resume: [{ interruptId: interrupt.id, status: "resolved", payload: { approved: true } }] });
    expect(at.provider.calls.map((entry) => entry.method)).toEqual(["provision", "prepare", "execute"]);
    expect(JSON.parse(result(frames)!)).toEqual({ exitCode: 0, timedOut: false, truncated: false, stdout: "hi\n", stderr: "" });
    const types: string[] = frames.map((frame) => frame.type);
    expect(types.indexOf("ACTIVITY_SNAPSHOT")).toBeGreaterThan(-1);
    expect(types.lastIndexOf("ACTIVITY_DELTA")).toBeLessThan(types.indexOf("TOOL_CALL_RESULT"));
    expect(types.filter((type) => type === "TOOL_CALL_RESULT")).toHaveLength(1);

    const effects = await observer.db.select().from(externalEffects).where(eq(externalEffects.userId, at.userId));
    expect(effects.map((effect) => [effect.tool, effect.status])).toEqual([["run_command", "completed"]]);
    const audit = (await listAuditEvents(observer.db, { userId: at.userId })).reverse().map((row) => [row.eventType, row.decision, row.decisionSource]);
    expect(audit).toEqual([["action.decided", "ask", "sandbox_commands"], ["action.approved", expect.anything(), expect.anything()], ["action.decided", "allow", "approval"]]);
    expect(await computerRow(at)).toMatchObject({ state: "running", generation: 1, fence: 1, workspaceRevision: 1, workspacePending: false, leaseOwner: null, providerRef: `fake-${at.botId}` });

    // The same approval again runs nothing.
    await run(at, { resume: [{ interruptId: interrupt.id, status: "resolved", payload: { approved: true } }] }).catch(() => []);
    expect(at.provider.calls.filter((entry) => entry.method === "execute")).toHaveLength(1);
  });

  test("read_file and list_files run without asking; an escaping path never reaches the gateway or the computer", async () => {
    const at = await setup([call("read_file", { path: "../etc/passwd" }), call("list_files", {}), answer]);
    const frames = await run(at, { text: "đọc" });
    const results = frames.filter((frame) => frame.type === "TOOL_CALL_RESULT") as Array<BaseEvent & { content: string }>;
    expect(results[0]!.content).toBe("invalid arguments");
    expect(JSON.parse(results[1]!.content)).toEqual({ entries: [], truncated: false });
    expect(at.provider.calls.map((entry) => entry.method)).toEqual(["provision", "prepare", "listFiles"]);
    expect((await listAuditEvents(observer.db, { userId: at.userId })).map((row) => row.action)).toEqual(["list_files"]);
    expect(await computerRow(at)).toMatchObject({ workspaceRevision: 0, workspaceCheckpointAt: null, workspacePending: false });
  });

  test("workspace metadata survives a new generation and rejects an expired or replaced claim", async () => {
    const at = await setup([answer]);
    const db = observer.db;
    const scope = { userId: at.userId, botId: at.botId, providerKind: "fake" as const, leaseMs: 1000 };
    const start = new Date();
    const first = await claimBotComputer(db, { ...scope, owner: crypto.randomUUID(), now: start });
    if (typeof first === "string") throw new Error("Expected a workspace claim");
    const old = { ...scope, owner: first.owner, fence: first.fence, generation: first.row.generation, now: start };
    expect(await markBotComputerWorkspacePending(db, old)).toBe(true);
    const later = new Date(start.getTime() + 2000);
    expect(await checkpointBotComputerWorkspace(db, { ...old, now: later })).toBe(false);
    const second = await claimBotComputer(db, { ...scope, owner: crypto.randomUUID(), now: later });
    if (typeof second === "string") throw new Error("Expected a new workspace claim");
    const next = { ...scope, owner: second.owner, fence: second.fence, generation: second.row.generation, now: later };
    expect(next.generation).toBe(old.generation);
    expect(await checkpointBotComputerWorkspace(db, { ...old, now: later })).toBe(false);
    expect(await markBotComputerWorkspacePending(db, { ...next, generation: old.generation + 1 })).toBe(false);
    expect(await checkpointBotComputerWorkspace(db, next)).toBe(true);
    expect(await checkpointBotComputerWorkspace(db, next)).toBe(false);

    await recordBotComputer(db, { ...next, state: "error" });
    const last = await claimBotComputer(db, { ...scope, owner: crypto.randomUUID(), now: new Date(later.getTime() + 2000) });
    if (typeof last === "string") throw new Error("Expected a new generation");
    expect(last.row).toMatchObject({ generation: old.generation + 1, workspaceRevision: 1, workspaceCheckpointAt: later });
    expect(await checkpointBotComputerWorkspace(db, { ...next, owner: last.owner, fence: last.fence })).toBe(false);
  });

  test("idle stop flushes pending metadata before asking the provider to stop", async () => {
    const at = await setup([answer]);
    const db = observer.db;
    const now = new Date();
    const scope = { userId: at.userId, botId: at.botId };
    const claim = await claimBotComputer(db, { ...scope, providerKind: "fake", owner: crypto.randomUUID(), leaseMs: 1000, now });
    if (typeof claim === "string") throw new Error("Expected a workspace claim");
    const held = { ...scope, owner: claim.owner, fence: claim.fence, generation: claim.row.generation, now };
    await recordBotComputer(db, { ...held, state: "running", providerRef: "fixture", used: true, now: new Date(now.getTime() - 610_000) });
    expect(await markBotComputerWorkspacePending(db, held)).toBe(true);
    const provider = new FakeSandboxProvider();
    const duringStop: unknown[] = [];
    provider.stop = async (stopping) => {
      if (stopping.botId === at.botId) duringStop.push(await computerRow(at));
    };
    const reaper = createSandboxLifecycle({ db, provider, deployment: "test", egressCeiling: CEILING, now: () => new Date(now.getTime() + 2000) });
    await reaper.reapIdle(new AbortController().signal);
    expect(duringStop).toMatchObject([{ workspaceRevision: 1, workspacePending: false, workspaceCheckpointAt: expect.any(Date) }]);
    expect(await computerRow(at)).toMatchObject({ state: "stopped", workspaceRevision: 1 });
  });

  test("every operation provisions with the bot's effective network policy from the database (owner ∩ operator)", async () => {
    const at = await setup([call("list_files", {}, "call_list_first"), call("list_files", {}, "call_list_second"), answer]);
    const egressOf = () => at.provider.calls.filter((entry) => entry.method === "provision").map((entry) => (entry.detail as { egress: unknown }).egress);
    // Web access is on by default. Turning it off enables the existing allowlist policy.
    await at.lifecycle.run({ userId: at.userId, botId: at.botId, threadId: at.threadId, runId: crypto.randomUUID(), signal: AbortSignal.timeout(10_000), ttlMs: 60_000 }, {} as never, async () => undefined);
    await putBotWebAccess(observer.db, { userId: at.userId, botId: at.botId, webAccess: false });
    await putBotSandboxEgress(observer.db, { userId: at.userId, botId: at.botId, enabled: true, hosts: ["api.example.com", "blocked.example.com"] });
    const frames = await run(at, { text: "liệt kê" });
    expect(frames.filter((frame) => frame.type === "TOOL_CALL_RESULT")).toMatchObject([
      { toolCallId: "call_list_first", content: '{"entries":[],"truncated":false}' },
      { toolCallId: "call_list_second", content: '{"entries":[],"truncated":false}' },
    ]);
    expect(egressOf()).toEqual([
      { revision: 1, hosts: [], mode: "open" },
      { revision: 2, hosts: ["api.example.com"] },
      { revision: 2, hosts: ["api.example.com"] },
    ]);
  });

  test("a deny rule wins over the default allow, and the sandbox tool is not offered", async () => {
    const at = await setup([call("list_files", {}), answer]);
    await insertPolicyRule(observer.db, { userId: at.userId, botId: at.botId, effect: "deny", match: { tools: ["list_files"] }, label: "test: deny listing" });
    await run(at, { text: "liệt kê" });
    expect(at.provider.calls).toEqual([]);
    const offered = (at.emulator.requests[0]!.body as { tools?: Array<{ function: { name: string } }> }).tools?.map((tool) => tool.function.name) ?? [];
    expect(offered).not.toContain("list_files");
    expect(offered).toContain("read_file");
  });

  test("a command that leaves processes running gets its computer removed when it ends", async () => {
    const dirty = await setup([call("run_command", { command: "nohup sleep 999 &" }), answer], async function* () {
      yield { type: "exit", code: 0, timedOut: false, truncated: false, clean: false };
    });
    // The bot-scoped allow is enough under the default personal Ask preference.
    await insertPolicyRule(observer.db, { userId: dirty.userId, botId: dirty.botId, effect: "allow", match: { tools: ["run_command"] }, label: "test: allow commands" });
    await run(dirty, { text: "chạy nền" });
    expect(dirty.provider.calls.map((entry) => entry.method)).toEqual(["provision", "prepare", "execute", "stop"]);
    expect(await computerRow(dirty)).toMatchObject({ state: "stopped", leaseOwner: null, providerRef: null });
  });

  test("busy while another lease lives; an old claim cannot write once a newer fence holds the row", async () => {
    const at = await setup([answer]);
    const first = await claimBotComputer(observer.db, { userId: at.userId, botId: at.botId, owner: crypto.randomUUID(), providerKind: "fake", leaseMs: 60_000 });
    expect(first).toMatchObject({ fence: 1, row: { generation: 1, state: "booting" } });
    expect(await claimBotComputer(observer.db, { userId: at.userId, botId: at.botId, owner: crypto.randomUUID(), providerKind: "fake", leaseMs: 60_000 })).toBe("busy");
    // The first worker's lease runs out; another worker takes the row.
    const later = new Date(Date.now() + 120_000);
    const second = await claimBotComputer(observer.db, { userId: at.userId, botId: at.botId, owner: crypto.randomUUID(), providerKind: "fake", leaseMs: 60_000, now: later });
    expect(second).toMatchObject({ fence: 2 });
    if (typeof first === "string") throw new Error("unreachable");
    expect(await recordBotComputer(observer.db, { userId: at.userId, botId: at.botId, owner: first.owner, fence: first.fence, state: "running", providerRef: "stale" })).toBe(false);
    // Another user's bot is not found, whatever the id.
    const stranger = await seedActor(observer.db);
    actors.push(stranger);
    expect(await claimBotComputer(observer.db, { userId: stranger, botId: at.botId, owner: crypto.randomUUID(), providerKind: "fake", leaseMs: 60_000 })).toBe("not_found");
  });

  test("an operation whose claim was taken over never removes the computer; it marks the row dirty and the holder removes it, audited first", async () => {
    const at = await setup([answer]);
    const scope = { userId: at.userId, botId: at.botId, threadId: at.threadId, ttlMs: 60_000 };
    const stops = () => at.provider.calls.filter((entry) => entry.method === "stop");
    // B is another worker that claims the row once A's lease (ttl + 30 s) ran out.
    const later = createSandboxLifecycle({ db: observer.db, provider: at.provider, deployment: "test", egressCeiling: CEILING, now: () => new Date(Date.now() + 120_000) });
    let releaseB!: () => void;
    const gateB = new Promise<void>((resolve) => (releaseB = resolve));
    let startedB!: () => void;
    const runningB = new Promise<void>((resolve) => (startedB = resolve));
    let runB: Promise<void> | undefined;
    await at.lifecycle.run({ ...scope, runId: crypto.randomUUID(), signal: AbortSignal.timeout(10_000) }, {} as never, async (session) => {
      session.markDirty();
      runB = later.run({ ...scope, runId: crypto.randomUUID(), signal: AbortSignal.timeout(10_000) }, {} as never, async () => {
        startedB();
        await gateB;
      });
      await runningB;
    });
    // A ended dirty without its claim: B's computer is not stopped, the row is dirty and still B's.
    expect(stops()).toEqual([]);
    expect(await computerRow(at)).toMatchObject({ state: "running", generation: 1, dirty: true, leaseOwner: expect.any(String) });
    const stoppedRows = async () => (await listAuditEvents(observer.db, { userId: at.userId })).filter((row) => row.eventType === "sandbox.computer_stopped");
    expect(await stoppedRows()).toEqual([]);

    // B holds the claim: it removes the dirty computer when it ends, after an audit row.
    releaseB();
    await runB;
    expect(stops()).toHaveLength(1);
    expect(await computerRow(at)).toMatchObject({ state: "stopped", dirty: false, leaseOwner: null, providerRef: null });
    const [stopped] = await stoppedRows();
    expect(stopped).toMatchObject({ botId: at.botId, threadId: at.threadId, initiatorKind: "system", action: "sandbox.computer_stop", decision: "allow", decisionSource: "lifecycle", carriedOut: true, target: { computerGeneration: "1", stopReason: "dirty" } });
  });

  test("the next operation never reuses a computer a taken-over claim marked dirty; it starts a new generation", async () => {
    const at = await setup([answer]);
    const scope = { userId: at.userId, botId: at.botId, threadId: at.threadId, ttlMs: 60_000 };
    const later = createSandboxLifecycle({ db: observer.db, provider: at.provider, deployment: "test", egressCeiling: CEILING, now: () => new Date(Date.now() + 120_000) });
    await at.lifecycle.run({ ...scope, runId: crypto.randomUUID(), signal: AbortSignal.timeout(10_000) }, {} as never, async (session) => {
      session.markDirty();
      // Another worker takes the row over after A's lease and finishes before A does.
      await later.run({ ...scope, runId: crypto.randomUUID(), signal: AbortSignal.timeout(10_000) }, {} as never, async () => undefined);
    });
    expect(await computerRow(at)).toMatchObject({ dirty: true, generation: 1, leaseOwner: null });
    at.provider.calls.length = 0;
    await later.run({ ...scope, runId: crypto.randomUUID(), signal: AbortSignal.timeout(10_000) }, {} as never, async () => undefined);
    expect(at.provider.calls.filter((entry) => entry.method === "provision").map((entry) => entry.generation)).toEqual([2]);
    expect(await computerRow(at)).toMatchObject({ dirty: false, generation: 2, state: "running" });
  });

  test("a dirty row whose holder died is reaped as soon as its lease ends, not after 10 minutes", async () => {
    const at = await setup([answer]);
    const scope = { userId: at.userId, botId: at.botId, threadId: at.threadId, ttlMs: 60_000 };
    let taken: Awaited<ReturnType<typeof claimBotComputer>> | undefined;
    await at.lifecycle.run({ ...scope, runId: crypto.randomUUID(), signal: AbortSignal.timeout(10_000) }, {} as never, async (session) => {
      session.markDirty();
      // A worker takes the row over after A's lease, then dies holding it (lease 1 s).
      taken = await claimBotComputer(observer.db, { userId: at.userId, botId: at.botId, owner: crypto.randomUUID(), providerKind: "fake", leaseMs: 1_000, now: new Date(Date.now() + 120_000) });
    });
    expect(taken).toMatchObject({ row: { generation: 1 } });
    expect(await computerRow(at)).toMatchObject({ dirty: true, state: "running" });
    const soon = createSandboxLifecycle({ db: observer.db, provider: at.provider, deployment: "test", egressCeiling: CEILING, now: () => new Date(Date.now() + 125_000) });
    expect(await soon.reapIdle(new AbortController().signal)).toBeGreaterThanOrEqual(1);
    expect(at.provider.calls.filter((entry) => entry.method === "stop" && entry.botId === at.botId)).toHaveLength(1);
    expect(await computerRow(at)).toMatchObject({ state: "stopped", dirty: false, leaseOwner: null });
    const stopped = (await listAuditEvents(observer.db, { userId: at.userId })).filter((row) => row.eventType === "sandbox.computer_stopped");
    expect(stopped.map((row) => [row.threadId, row.target])).toEqual([[null, { computerGeneration: "1", stopReason: "dirty" }]]);
  });

  test("the worker reaps abandoned claims at expiry and sleeps clean computers after ten minutes", async () => {
    const at = await setup([call("list_files", {}), answer]);
    await run(at, { text: "liệt kê" });
    expect(await computerRow(at)).toMatchObject({ state: "running" });
    // A worker died while holding another bot's computer: its lease is left behind.
    const orphan = await setup([answer]);
    const held = await claimBotComputer(observer.db, { userId: orphan.userId, botId: orphan.botId, owner: crypto.randomUUID(), providerKind: "fake", leaseMs: 1_000 });
    if (typeof held === "string") throw new Error("unreachable");
    await recordBotComputer(observer.db, { userId: orphan.userId, botId: orphan.botId, owner: held.owner, fence: held.fence, state: "running", providerRef: `fake-${orphan.botId}` });

    const at5 = createSandboxLifecycle({ db: observer.db, provider: at.provider, deployment: "test", egressCeiling: CEILING, now: () => new Date(Date.now() + 5 * 60_000) });
    await at5.reapIdle(new AbortController().signal);
    expect(at.provider.calls.filter((entry) => entry.method === "stop").map((entry) => entry.botId)).toContain(orphan.botId);
    expect(at.provider.calls.filter((entry) => entry.method === "stop").map((entry) => entry.botId)).not.toContain(at.botId);
    expect(await computerRow(orphan)).toMatchObject({ state: "stopped", leaseOwner: null });

    const at11 = createSandboxLifecycle({ db: observer.db, provider: at.provider, deployment: "test", egressCeiling: CEILING, now: () => new Date(Date.now() + 11 * 60_000) });
    await at11.reapIdle(new AbortController().signal);
    expect(at.provider.calls.filter((entry) => entry.method === "stop").map((entry) => entry.botId)).toEqual(expect.arrayContaining([at.botId, orphan.botId]));
    expect(await computerRow(at)).toMatchObject({ state: "suspended", leaseOwner: null });
    expect(await computerRow(orphan)).toMatchObject({ state: "stopped", leaseOwner: null });
    // The next use starts a new generation: the old token and approvals of a removed computer are gone with it.
    const again = await claimBotComputer(observer.db, { userId: at.userId, botId: at.botId, owner: crypto.randomUUID(), providerKind: "fake", leaseMs: 60_000 });
    expect(again).toMatchObject({ row: { generation: 2, state: "booting" } });
  });

  test("run_command's ask and allow rows name the computer generation the decision expects", async () => {
    const at = await setup([call("run_command", { command: "true" }), answer], async function* () {
      yield { type: "exit", code: 0, timedOut: false, truncated: false, clean: true };
    });
    // A computer of generation 1 is running: the command expects that one.
    await at.lifecycle.run({ userId: at.userId, botId: at.botId, threadId: at.threadId, runId: crypto.randomUUID(), signal: AbortSignal.timeout(10_000), ttlMs: 60_000 }, {} as never, async () => undefined);
    const asked = await run(at, { text: "chạy" });
    const interrupt = (asked.at(-1) as Finished).outcome!.interrupts![0]!;
    await run(at, { resume: [{ interruptId: interrupt.id, status: "resolved", payload: { approved: true } }] });
    const decided = (await listAuditEvents(observer.db, { userId: at.userId })).filter((row) => row.action === "run_command" && row.eventType === "action.decided").reverse();
    expect(decided.map((row) => [row.decision, row.target])).toEqual([["ask", { computerGeneration: "1" }], ["allow", { computerGeneration: "1" }]]);
    expect(at.provider.calls.filter((entry) => entry.method === "execute").map((entry) => entry.generation)).toEqual([1]);
  });

  test("characterization: a run_command approval asked before its target named the generation still resumes, once", async () => {
    const at = await setup([call("run_command", { command: "echo old" }), answer], async function* () {
      yield { type: "exit", code: 0, timedOut: false, truncated: false, clean: true };
    });
    // The tools as they were before (no target beyond describe): the pending approval's target is {}.
    const legacy = createToolRegistry({ sandbox: at.lifecycle }).map((tool) =>
      Object.freeze(Object.fromEntries(Object.entries(tool).filter(([key]) => key !== "observedTarget"))) as unknown as typeof tool,
    );
    const old = createAgentHarness({ toolRegistry: legacy, runtime: framesOf(at.emulator.runtime({ model: "emulator", timeoutMs: 5000 })) });
    onTestFinished(() => old.close());
    const response = await postRun(old.app, { userId: at.userId, body: runBody({ threadId: at.threadId, messages: [{ id: crypto.randomUUID(), role: "user", content: "chạy" }] }) });
    const asked = await readSseEvents(response);
    const interrupt = (asked.at(-1) as Finished).outcome!.interrupts![0]!;
    const ask = (await listAuditEvents(observer.db, { userId: at.userId })).find((row) => row.action === "run_command" && row.decision === "ask");
    expect(ask?.target).toEqual({});

    const frames = await run(at, { resume: [{ interruptId: interrupt.id, status: "resolved", payload: { approved: true } }] });
    expect(JSON.parse(result(frames)!)).toMatchObject({ exitCode: 0 });
    expect(at.provider.calls.filter((entry) => entry.method === "execute")).toHaveLength(1);
  });

  test("off by default (no sandbox tool); defaults for new users equal the data migration's; sandbox rows go with the bot", async () => {
    expect(toolRegistry.map((entry) => entry.name)).not.toContain("run_command");
    expect(sandboxLifecycle(observer.db, { provider: "none", deployment: "dev", egressCeiling: CEILING })).toBeUndefined();
    const sql = readFileSync(`${migrationsFolder}/0064_sandbox_tool_defaults.sql`, "utf8");
    const sandboxDefaults = DEFAULT_POLICY_RULES.filter((rule) => rule.match.tools.some((tool) => ["run_command", "write_file", "list_files", "read_file"].includes(tool)));
    // GOV1: commands ask through approval_preferences.sandbox_commands; 0092 removed the seeded asks.
    expect(sandboxDefaults.map((rule) => [rule.effect, rule.label])).toEqual([["allow", "default: list and read sandbox files"]]);
    for (const rule of sandboxDefaults) expect(sql).toContain(`('${rule.effect}', '${JSON.stringify(rule.match)}', '${rule.label}')`);

    const at = await setup([answer]);
    expect(await claimBotComputer(observer.db, { userId: at.userId, botId: at.botId, owner: crypto.randomUUID(), providerKind: "fake", leaseMs: 60_000 })).toMatchObject({ fence: 1 });
    await observer.db.delete(bots).where(eq(bots.id, at.botId));
    expect(await observer.db.select().from(botComputers).where(eq(botComputers.botId, at.botId)).orderBy(asc(botComputers.createdAt))).toEqual([]);
  });
});

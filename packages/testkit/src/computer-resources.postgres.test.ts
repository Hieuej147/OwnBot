import { and, eq, sql } from "drizzle-orm";
import { migrate } from "drizzle-orm/postgres-js/migrator";
import { expect, onTestFinished, test, vi } from "vitest";
import { SandboxUnavailableError, type ActionPermit } from "@ownbot/adapter-kit";
import { FakeSandboxProvider } from "@ownbot/adapters";
import type { ComputerResourceLane } from "@ownbot/contracts";
import {
  botComputerResources, botComputerSessions, createRun, createThread, finishRun, getBotComputer, getRunForThreadUser,
  hostBotGrants, insertPolicyRule, requestRunStop, runs, setUserRole, updateApprovalPreferences,
} from "@ownbot/db";
import { applyMigrationsBefore, createScratchDatabase, migrationsFolder } from "@ownbot/db/migration-test-db";
import { seedBot, seedDevUser } from "@ownbot/db/test-seed";
import { createActionGateway, createDbAuditStore, createDbPolicySource } from "@ownbot/runner/gateway/gateway.ts";
import { createSandboxLifecycle, type ComputerSession } from "@ownbot/runner/sandbox/lifecycle.ts";
import { createSandboxTools } from "@ownbot/runner/tools/builtin/sandbox.ts";
import { governedTools } from "@ownbot/runner/tools/governed.ts";

const postgresTest = test.skipIf(process.env.VERIFY_DATABASE !== "1");
const permit = {} as ActionPermit;
const signal = new AbortController().signal;

function gate() {
  let open!: () => void;
  const wait = new Promise<void>((resolve) => { open = resolve; });
  return { open, wait };
}

async function setup({ team = false, upgrade = false, legacy = false } = {}) {
  const scratch = await createScratchDatabase();
  onTestFinished(() => scratch.drop());
  const { db } = scratch.handle;
  if (upgrade) await applyMigrationsBefore(scratch.handle, 193);
  else await migrate(db, { migrationsFolder });
  const userId = crypto.randomUUID();
  await seedDevUser(db, { id: userId, email: `resource-${userId}@example.com` });
  const { id: botId } = await seedBot(db, { userId });
  const scope = { userId, botId };
  const provider = new FakeSandboxProvider();
  const provision = provider.provision.bind(provider);
  const boots = vi.spyOn(provider, "provision").mockImplementation(async (request) => ({
    ...await provision(request), ...(legacy ? {} : { sessionCapacity: 4 }),
  }));
  let time = Date.now();
  const now = () => new Date(time);
  const advance = (ms: number) => { time += ms; };
  const lifecycle = createSandboxLifecycle({ db, provider, deployment: "test", egressCeiling: new Set(), now,
    computerMode: team ? "team" : "private" });
  await lifecycle.start(scope, "start");
  if (upgrade) await migrate(db, { migrationsFolder });

  async function turn(title: string, actor = userId) {
    const thread = await createThread(db, { userId: actor, botId, title });
    const run = await createRun(db, { threadId: thread.id, status: "running" });
    return { userId: actor, botId, threadId: thread.id, runId: run.id };
  }
  type Turn = Awaited<ReturnType<typeof turn>>;
  type Result = { started: boolean; changed?: boolean; generation?: number; error?: string; message?: string };
  const desktop = (turn: Turn, operation: (session: ComputerSession) => Promise<Result>, options: {
    signal?: AbortSignal; pauseIdle?: () => () => void; lane?: ComputerResourceLane;
  } = {}) => lifecycle.run<Result>({
    ...turn, signal: options.signal ?? signal, ttlMs: 210_000, reuseAgent: true,
    resource: { name: "desktop", lane: options.lane ?? "interactive", pauseIdle: options.pauseIdle,
      inUse: (message) => ({ started: false, error: "in_use", message }) },
  }, permit, operation);
  const use = async ({ computer, resource }: ComputerSession) => ({
    started: true, changed: resource?.changed, generation: computer.generation,
  });
  const sessions = () => db.select().from(botComputerSessions).where(eq(botComputerSessions.botId, botId));
  const holds = () => db.select().from(botComputerResources).where(eq(botComputerResources.botId, botId));
  const finish = (turn: Turn) => finishRun(db, { ...turn, from: ["running"], to: "completed", finishedAt: now(), events: [] });
  const loseWorker = (turn: Turn) => db.update(runs).set({ leaseOwner: crypto.randomUUID(), leaseUntil: sql`clock_timestamp()` })
    .where(and(eq(runs.threadId, turn.threadId), eq(runs.id, turn.runId)));

  async function shellTools(turn: Turn) {
    await updateApprovalPreferences(db, turn.userId, { sandboxCommands: "allow" });
    await insertPolicyRule(db, { userId: turn.userId, effect: "allow", match: { tools: ["run_command", "list_files"] } });
    const gateway = createActionGateway({ audit: createDbAuditStore(db), policies: createDbPolicySource(db) });
    const stored = new Map<string, string>();
    const { tools } = governedTools({
      db, gateway, registry: createSandboxTools(lifecycle), scope: { ...turn, initiator: "person" },
      storedArguments: async (id) => stored.get(id)!,
    });
    return async (name: string, input: object) => {
      const toolCallId = crypto.randomUUID();
      stored.set(toolCallId, JSON.stringify(input));
      return tools.find((tool) => tool.name === name)!.execute(input, { toolCallId });
    };
  }
  const stop = ({ userId, threadId, runId }: Turn) => requestRunStop(db, { userId, threadId, runId });
  return { db, scope, stop, boots, now, advance, lifecycle, turn, desktop, use, sessions, holds, finish, loseWorker, shellTools };
}

// Advance only the wait clock. Postgres and the resource lease use their own clocks in these tests.
function expireWait(waitMs: number) {
  vi.useFakeTimers({ toFake: ["performance"] });
  onTestFinished(() => { vi.useRealTimers(); });
  const resume = vi.fn();
  return { resume, pauseIdle: vi.fn(() => { vi.advanceTimersByTime(waitMs); return resume; }) };
}

postgresTest("racing runs admit one operation and the other run completes after an in_use result", async () => {
  const { db, scope, turn, desktop, use, finish, sessions } = await setup();
  const contenders = await Promise.all([turn("Research <notes>"), turn("Review <tasks>")]);
  const before = await getBotComputer(db, scope);
  const release = gate();
  const { pauseIdle, resume } = expireWait(5_000);
  const jobs = contenders.map((candidate) => desktop(candidate, async (session) => {
    await release.wait;
    return use(session);
  }, { pauseIdle }));
  try {
    const loser = await Promise.race(jobs);
    expect(loser).toMatchObject({ error: "in_use", message: expect.stringContaining("\\u003c") });
    expect(loser.message).toContain("web search or fetch");
    expect(loser.message).toContain("Tell the person");
    expect(pauseIdle).toHaveBeenCalledOnce();
    expect(resume).toHaveBeenCalledOnce();
    const [admitted] = await sessions();
    expect(await sessions()).toHaveLength(1);
    expect((await getBotComputer(db, scope))?.fence).toBe(before?.fence);
    const waitingTurn = contenders.find((candidate) => candidate.runId !== admitted?.runId)!;
    expect(await finish(waitingTurn)).toMatchObject({ ok: true });
    expect(await getRunForThreadUser(db, waitingTurn)).toMatchObject({ status: "completed" });
  } finally {
    release.open();
    await Promise.allSettled(jobs);
  }
  expect((await Promise.all(jobs)).filter((result) => result.started)).toHaveLength(1);
});

postgresTest("the run keeps its hold across shell and file calls and hands it off after idle", async () => {
  const { advance, turn, desktop, use, shellTools } = await setup();
  const task = await turn("Task");
  const chat = await turn("Chat");
  await expect(desktop(task, use)).resolves.toMatchObject({ started: true });
  const call = await shellTools(task);
  advance(45_000);
  await expect(call("run_command", { command: "pwd" })).resolves.toMatchObject({ exitCode: 0 });
  const otherCall = await shellTools(chat);
  await expect(otherCall("list_files", { path: "." })).resolves.toMatchObject({ entries: [] });
  const { pauseIdle } = expireWait(60_000);
  await expect(desktop(chat, use, { lane: "background", pauseIdle })).resolves.toMatchObject({ error: "in_use" });
  await expect(desktop(task, use)).resolves.toMatchObject({ started: true, changed: false });
  advance(120_000);
  await expect(desktop(chat, use)).resolves.toMatchObject({ started: true, changed: true });
});

postgresTest.each(["finished run", "expired worker"] as const)("an idle hold is available immediately after a %s", async (reason) => {
  const { turn, desktop, use, finish, loseWorker } = await setup();
  const task = await turn("Original");
  const chat = await turn("Next");
  await desktop(task, use);
  if (reason === "finished run") await finish(task);
  else await loseWorker(task);
  await expect(desktop(chat, use)).resolves.toMatchObject({ started: true, changed: true });
});

postgresTest("an active takeover stays exclusive past idle and starts the idle clock on completion", async () => {
  const { now, advance, turn, desktop, use, holds } = await setup();
  const task = await turn("Takeover");
  const chat = await turn("Next");
  const entered = gate();
  const release = gate();
  const { pauseIdle } = expireWait(5_000);
  const takeover = desktop(task, async (session) => {
    entered.open();
    await release.wait;
    return use(session);
  });
  try {
    await entered.wait;
    advance(200_000);
    await expect(desktop(chat, use, { pauseIdle })).resolves.toMatchObject({ error: "in_use" });
  } finally {
    release.open();
    await takeover;
  }
  expect(await holds()).toMatchObject([{ leaseUntil: null, lastUsedAt: now() }]);
  await expect(desktop(chat, use, { pauseIdle })).resolves.toMatchObject({ error: "in_use" });
  advance(120_000);
  await expect(desktop(chat, use)).resolves.toMatchObject({ changed: true });
});

postgresTest("Stop cancels the wait immediately and restores idle tracking without taking a slot", async () => {
  const { stop, turn, desktop, use, sessions } = await setup();
  await desktop(await turn("Holder"), use);
  const contender = await turn("Waiting");
  const waiting = gate();
  const controller = new AbortController();
  const stopped = new Error("Stopped");
  const resume = vi.fn();
  const job = desktop(contender, use, {
    signal: controller.signal, lane: "background", pauseIdle: () => { waiting.open(); return resume; },
  });
  const cancelled = expect(job).rejects.toBe(stopped);
  try {
    await waiting.wait;
    expect(await sessions()).toHaveLength(0);
    const storedStop = stop(contender);
    controller.abort(stopped);
    expect(await storedStop).toBe("requested");
  } finally {
    controller.abort(stopped);
    await cancelled;
  }
  expect(resume).toHaveBeenCalledOnce();
});

postgresTest("a failed operation leaves the run free to try again at once", async () => {
  const { turn, desktop, use, holds } = await setup();
  const task = await turn("Task");
  await expect(desktop(task, async () => { throw new SandboxUnavailableError(); })).rejects.toThrow(SandboxUnavailableError);
  expect(await holds()).toMatchObject([{ leaseUntil: null, operationId: null }]);
  await expect(desktop(task, use)).resolves.toMatchObject({ started: true, changed: false });
});

postgresTest("stopping a run during an operation frees the desktop for the next conversation at once", async () => {
  const { stop, turn, desktop, use } = await setup();
  const task = await turn("Stopped");
  const controller = new AbortController();
  const stopped = new Error("Stopped");
  await expect(desktop(task, async ({ context }) => {
    await stop(task);
    controller.abort(stopped);
    context.signal.throwIfAborted();
    return { started: true };
  }, { signal: controller.signal })).rejects.toBe(stopped);
  const { pauseIdle } = expireWait(5_000);
  await expect(desktop(await turn("Next"), use, { pauseIdle })).resolves.toMatchObject({ started: true, changed: true });
});

postgresTest("team actors using the same bot have separate desktops and never receive each other's title or hold", async () => {
  const { db, scope, boots, turn, desktop, use, holds } = await setup({ team: true });
  const member = crypto.randomUUID();
  await seedDevUser(db, { id: member, email: `member-${member}@example.com` });
  await setUserRole(db, scope.userId, "owner");
  await setUserRole(db, member, "member");
  await db.insert(hostBotGrants).values({ userId: member, botId: scope.botId, level: "chat" });
  const ownerTurn = await turn("Private owner title");
  const memberTurn = await turn("Member conversation", member);
  await desktop(ownerTurn, use);
  await expect(desktop(memberTurn, use))
    .resolves.toEqual({ started: true, changed: false, generation: 1 });
  const ownerRequest = boots.mock.calls.at(-2)?.[0];
  const memberRequest = boots.mock.lastCall?.[0];
  // A member's computer stays private in Team mode: its own resources and no Team storage.
  expect(memberRequest).toMatchObject({ sharedWorkspace: true });
  expect(memberRequest?.ownerKey).not.toBe(ownerRequest?.ownerKey);
  expect(ownerRequest?.teamKey).toBeDefined();
  expect(memberRequest?.teamKey).toBeUndefined();
  await expect(desktop({ ...ownerTurn, userId: member }, use)).rejects.toThrow("the bot is gone");
  expect(await holds()).toHaveLength(2);
});

postgresTest("the upgrade preserves the computer and a new generation clears the old hold", async () => {
  const { scope, lifecycle, turn, desktop, use } = await setup({ upgrade: true });
  await expect(desktop(await turn("Original"), use)).resolves.toMatchObject({ generation: 1 });
  await lifecycle.stop(scope);
  await expect(desktop(await turn("Next"), use)).resolves.toMatchObject({ started: true, generation: 2, changed: true });
});

postgresTest("a legacy image checks the resource inside the run's existing CLI session", async () => {
  const { lifecycle, turn, desktop, use, sessions } = await setup({ legacy: true });
  const first = await turn("CLI chat");
  const second = await turn("Next chat");
  await lifecycle.run({ ...first, lane: "interactive", signal, ttlMs: 240_000 }, permit, async () => {
    await expect(desktop(first, async (session) => {
      expect(await sessions()).toHaveLength(1);
      return use(session);
    })).resolves.toMatchObject({ started: true, changed: false });
    const { pauseIdle } = expireWait(5_000);
    await expect(desktop(second, use, { pauseIdle })).resolves.toMatchObject({ error: "in_use" });
  });
});

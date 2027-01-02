import { eq, sql } from "drizzle-orm";
import { migrate } from "drizzle-orm/postgres-js/migrator";
import { expect, onTestFinished, test, vi } from "vitest";
import { SandboxUnavailableError, type ActionPermit } from "@ownbot/adapter-kit";
import { DockerSandboxProvider } from "@ownbot/adapters";
import type { ComputerSessionLane } from "@ownbot/contracts";
import {
  admitBotComputerSession, botComputerSessions, claimBotComputerForMaintenance, claimBotComputerForRemoval,
  claimIdleBotComputers, claimRunLease, createBot, createDb, createRun, createThread, endBotComputerSession, getBotComputer, getProviderAccount, lockProviderAccount,
  putBotWebAccess, recordBotComputer, renderRunDispatchMetrics, renewBotComputerSession, requestRunStop, revokeUserAccess, runs, startBootedBotComputerSession,
} from "@ownbot/db";
import { applyMigrationsBefore, createScratchDatabase, migrationsFolder } from "@ownbot/db/migration-test-db";
import { seedBot, seedDevUser } from "@ownbot/db/test-seed";
import { captureLogs } from "@ownbot/runner/logging/memory-sink.ts";
import { createSandboxLifecycle } from "@ownbot/runner/sandbox/lifecycle.ts";

const postgresTest = test.skipIf(process.env.VERIFY_DATABASE !== "1");
const permit = {} as ActionPermit;
const signal = new AbortController().signal;

function gate() {
  let open!: () => void;
  const wait = new Promise<void>((resolve) => { open = resolve; });
  return { open, wait };
}

async function setup() {
  const scratch = await createScratchDatabase();
  onTestFinished(() => scratch.drop());
  const { db } = scratch.handle;
  await migrate(db, { migrationsFolder });
  const userId = crypto.randomUUID();
  await seedDevUser(db, { id: userId, email: `actor-${userId}@example.com` });
  const { id: botId } = await seedBot(db, { userId });
  const scope = { userId, botId };
  const provider = new DockerSandboxProvider({ supervisorUrl: "http://127.0.0.1:4300", supervisorToken: "s".repeat(40) });
  const boots = vi.spyOn(provider, "provision").mockImplementation(async (request) => ({
    id: "fixture", botId: request.botId, kind: "docker", generation: request.generation, providerRef: "fixture", fresh: !request.join, sessionCapacity: 2,
  }));
  const stops = vi.spyOn(provider, "stop").mockResolvedValue();
  vi.spyOn(provider, "prepare").mockResolvedValue();
  const lifecycle = createSandboxLifecycle({ db, provider, cliLimit: 2, deployment: "test", egressCeiling: new Set() });
  const runScope = (lane: ComputerSessionLane) => ({ ...scope, threadId: crypto.randomUUID(), runId: crypto.randomUUID(),
    ttlMs: 60_000, signal, lane });
  const sessions = () => db.select().from(botComputerSessions).where(eq(botComputerSessions.botId, botId));
  return { db, databaseUrl: scratch.url, scope, boots, stops, lifecycle, runScope, sessions };
}

postgresTest.each([
  ["another OpenCode bot's chat", "interactive", true, "opencode"],
  ["another Codex thread on the same bot", "interactive", false, "codex"],
  ["a Claude task started by the chat", "background", false, "claude"],
] as const)("%s waits for the direct provider account and continues after release", async (_label, lane, differentBot, provider) => {
  const { db, scope, lifecycle, runScope, sessions } = await setup();
  const botId = differentBot ? (await createBot(db, { userId: scope.userId, name: "Other bot" })).id : scope.botId;
  const account = { userId: scope.userId, provider };
  const direct = { hostAccount: true, agentProvider: account.provider };
  const entered = gate();
  const leave = gate();
  const waiting = gate();
  const first = lifecycle.run({ ...runScope("interactive"), ...direct }, permit, async () => {
    entered.open();
    await leave.wait;
  });
  await entered.wait;
  const writerRefusals = () => Number(/^ownbot_admission_provider_writer_refusals_total (\d+)$/m.exec(renderRunDispatchMetrics())?.[1]);
  const beforeWait = writerRefusals();
  const logs = captureLogs();
  onTestFinished(logs.restore);
  const pendingScope = runScope(lane);
  const second = lifecycle.run({ ...pendingScope, botId, ...direct, waitMs: 5_000,
    onAdmissionWait: (active) => { if (active) waiting.open(); } }, permit, async () => "completed");
  try {
    expect(await Promise.race([waiting.wait.then(() => "waiting"), second.catch(() => "failed")])).toBe("waiting");
    expect(writerRefusals()).toBeGreaterThan(beforeWait);
    expect(logs.events).toContainEqual(expect.objectContaining({ event: "sandbox.admission_wait", runId: pendingScope.runId, reason: "provider_writer" }));
    expect(await sessions()).toHaveLength(1);
    if (differentBot) expect((await getBotComputer(db, { ...scope, botId }))?.state).not.toBe("booting");
    expect((await getProviderAccount(db, account))?.writer).toBeTruthy();
    leave.open();
    await expect(second).resolves.toBe("completed");
    expect(logs.events).toContainEqual(expect.objectContaining({ event: "sandbox.admission_wait_finished", runId: pendingScope.runId, outcome: "admitted" }));
  } finally {
    leave.open();
    await Promise.allSettled([first, second]);
  }
  expect((await getProviderAccount(db, account))?.writer).toBeNull();
});

postgresTest("another provider and a gateway session can start while a direct account is held", async () => {
  const { db, scope, lifecycle, runScope } = await setup();
  const otherBot = await createBot(db, { userId: scope.userId, name: "Other bot" });
  const entered = gate();
  const leave = gate();
  const direct = lifecycle.run({ ...runScope("interactive"), hostAccount: true, agentProvider: "codex" }, permit, async () => {
    entered.open();
    await leave.wait;
  });
  try {
    await entered.wait;
    const target = { ...runScope("interactive"), botId: otherBot.id, waitMs: 0 };
    await expect(lifecycle.run({ ...target, hostAccount: true, agentProvider: "opencode" }, permit, async () => "other provider")).resolves.toBe("other provider");
    await expect(lifecycle.run({ ...target, modelGateway: true, agentProvider: "codex" }, permit, async () => "gateway")).resolves.toBe("gateway");
  } finally {
    leave.open();
    await Promise.allSettled([direct]);
  }
});

postgresTest("a full computer does not reserve the provider account, and cancelling its waiter changes neither lease", async () => {
  const { db, scope, lifecycle, runScope, sessions } = await setup();
  const otherBot = await createBot(db, { userId: scope.userId, name: "Other bot" });
  const account = { userId: scope.userId, provider: "opencode" as const };
  const direct = { hostAccount: true, agentProvider: account.provider };
  const enteredA = gate();
  const enteredB = gate();
  const leave = gate();
  const occupying = [enteredA, enteredB].map((entered) => lifecycle.run(runScope("interactive"), permit, async () => {
    entered.open();
    await leave.wait;
  }));
  const waiting = gate();
  const cancelled = new AbortController();
  let blocked: Promise<void> | undefined;
  try {
    await Promise.all([enteredA.wait, enteredB.wait]);
    blocked = lifecycle.run({ ...runScope("interactive"), ...direct, signal: cancelled.signal,
      onAdmissionWait: (active) => { if (active) waiting.open(); } }, permit, async () => { throw new Error("Unexpected admission"); });
    await Promise.race([waiting.wait, blocked]);
    expect((await getProviderAccount(db, account))?.writer ?? null).toBeNull();
    await expect(lifecycle.run({ ...runScope("interactive"), ...direct, botId: otherBot.id, waitMs: 0 }, permit, async () => "completed")).resolves.toBe("completed");
    cancelled.abort();
    await expect(blocked).rejects.toMatchObject({ name: "AbortError" });
    expect(await sessions()).toHaveLength(2);
    expect((await getProviderAccount(db, account))?.writer).toBeNull();
  } finally {
    cancelled.abort();
    leave.open();
    await Promise.allSettled([...occupying, blocked]);
  }
});

postgresTest("provider sign-in does not hold a waiting turn's computer row", async () => {
  const { databaseUrl, scope, lifecycle, runScope } = await setup();
  const editor = createDb(databaseUrl);
  const account = { userId: scope.userId, provider: "opencode" as const };
  const editing = gate();
  const finishedEditing = gate();
  const waiting = gate();
  const signIn = editor.db.transaction(async (tx) => {
    await lockProviderAccount(tx, account, true);
    editing.open();
    await finishedEditing.wait;
  });
  await editing.wait;
  const turn = lifecycle.run({ ...runScope("interactive"), hostAccount: true, agentProvider: account.provider,
    onAdmissionWait: (active) => { if (active) waiting.open(); } }, permit, async () => "completed");
  try {
    expect(await Promise.race([waiting.wait.then(() => "waiting"), turn])).toBe("waiting");
    await expect(lifecycle.run(runScope("operation"), permit, async () => "operation completed")).resolves.toBe("operation completed");
    finishedEditing.open();
    await expect(turn).resolves.toBe("completed");
  } finally {
    finishedEditing.open();
    await Promise.allSettled([signIn, turn]);
    await editor.close();
  }
});

postgresTest.each(["expired", "stopped"] as const)("a %s run in the provider queue never launches a CLI", async (reason) => {
  const { db, scope, lifecycle, runScope, boots } = await setup();
  const thread = await createThread(db, scope);
  const { id: runId } = await createRun(db, { threadId: thread.id });
  const runLease = await claimRunLease(db, { ...scope, threadId: thread.id, runId, owner: crypto.randomUUID(), durationMs: 60_000 });
  if (!runLease || typeof runLease === "string") throw new Error("Could not claim the test run");
  const entered = gate();
  const leave = gate();
  const waiting = gate();
  const direct = { hostAccount: true, agentProvider: "opencode" };
  const first = lifecycle.run({ ...runScope("interactive"), ...direct }, permit, async () => {
    entered.open();
    await leave.wait;
  });
  await entered.wait;
  const second = lifecycle.run({ ...runScope("interactive"), ...direct, threadId: thread.id, runId, runLease,
    onAdmissionWait: (active) => { if (active) waiting.open(); } }, permit, async () => { throw new Error("Unexpected launch"); });
  try {
    await Promise.race([waiting.wait, second]);
    if (reason === "stopped") expect(await requestRunStop(db, { userId: scope.userId, threadId: thread.id, runId })).toBe("requested");
    else await db.update(runs).set({ leaseUntil: sql`clock_timestamp() - interval '1 second'` }).where(eq(runs.id, runId));
    leave.open();
    await expect(second).rejects.toMatchObject({ name: reason === "stopped" ? "RunStopRequestedError" : "RunLeaseLostError" });
    expect(boots).toHaveBeenCalledOnce();
  } finally {
    leave.open();
    await Promise.allSettled([first, second]);
  }
});

postgresTest.each([true, false])("an unconfirmed exit releases the writer only if the computer confirms stop (%s)", async (canStop) => {
  const { db, scope, lifecycle, runScope, stops } = await setup();
  const account = { userId: scope.userId, provider: "opencode" as const };
  if (!canStop) stops.mockRejectedValueOnce(new Error("Supervisor unavailable"));
  let writer: string | null | undefined;
  await lifecycle.run({ ...runScope("interactive"), hostAccount: true, agentProvider: account.provider }, permit, async (session) => {
    writer = (await getProviderAccount(db, account))?.writer;
    expect(writer).toBeTruthy();
    session.markUnconfirmed();
  });
  expect(stops).toHaveBeenCalledOnce();
  expect((await getProviderAccount(db, account))?.writer).toBe(canStop ? null : writer);
});

postgresTest("boot transfers the hold atomically, then a chat completes alongside background work", async () => {
  const { db, scope, boots, lifecycle, runScope, sessions } = await setup();
  const booting = gate();
  const finishBoot = gate();
  const workStarted = gate();
  const finishWork = gate();
  const chatWaiting = gate();
  const testProvision = boots.getMockImplementation()!;
  boots.mockImplementationOnce(async (...args) => { booting.open(); await finishBoot.wait; return testProvision(...args); });
  const background = lifecycle.run(runScope("background"), permit, async ({ markWorkspacePending }) => {
    await markWorkspacePending();
    workStarted.open();
    await finishWork.wait;
  });
  await booting.wait;
  const chat = lifecycle.run({ ...runScope("interactive"), onAdmissionWait: (waiting) => { if (waiting) chatWaiting.open(); } }, permit,
    async ({ context }) => {
      await workStarted.wait;
      const active = await sessions();
      expect(active).toHaveLength(2);
      expect(active.every(({ fence, generation }) => fence === context.authority.fence && generation === context.authority.generation)).toBe(true);
      return "chat completed";
    });
  try {
    await chatWaiting.wait;
    await expect(lifecycle.stop(scope)).rejects.toMatchObject({ name: "SandboxBusyError" });
    finishBoot.open();
    await expect(chat).resolves.toBe("chat completed");
    expect(boots.mock.calls.map(([request]) => request.join)).toEqual([undefined, true]);
    expect(await getBotComputer(db, scope)).toMatchObject({ leaseOwner: null, workspacePending: true });
  } finally {
    finishBoot.open();
    finishWork.open();
    await Promise.allSettled([chat, background]);
  }
  expect(await getBotComputer(db, scope)).toMatchObject({ workspacePending: false, workspaceRevision: 1 });
});

postgresTest("a turn rejoins once when the computer does not answer, without disturbing others, and the last session replaces it", async () => {
  const { db, scope, boots, lifecycle, runScope, stops } = await setup();
  const entered = gate();
  const leave = gate();
  const work = lifecycle.run(runScope("background"), permit, async () => { entered.open(); await leave.wait; });
  const unreachable = () => boots.mockRejectedValueOnce(new SandboxUnavailableError());
  try {
    await entered.wait;
    unreachable();
    await expect(lifecycle.run(runScope("interactive"), permit, async () => "joined")).resolves.toBe("joined");
    unreachable();
    unreachable();
    await expect(lifecycle.run(runScope("interactive"), permit, async () => {})).rejects.toBeInstanceOf(SandboxUnavailableError);
    expect(await getBotComputer(db, scope)).toMatchObject({ dirty: false, state: "running" });
    expect(stops).not.toHaveBeenCalled();
  } finally {
    leave.open();
    await Promise.allSettled([work]);
  }
  unreachable();
  await expect(lifecycle.run(runScope("interactive"), permit, async ({ computer }) => computer.generation)).resolves.toBe(2);
  expect(stops).toHaveBeenCalledOnce();
  expect(await getBotComputer(db, scope)).toMatchObject({ dirty: false, state: "running" });
});

postgresTest("a stopped turn leaves chat open while a task works, and its computer is replaced when nobody uses it", async () => {
  const { db, scope, lifecycle, runScope, stops } = await setup();
  const entered = gate();
  const leave = gate();
  const work = lifecycle.run(runScope("background"), permit, async () => { entered.open(); await leave.wait; });
  const stopped = () => lifecycle.run(runScope("interactive"), permit, async ({ markUnconfirmed }) => {
    markUnconfirmed();
    throw new Error("Fixture stop");
  });
  try {
    await entered.wait;
    await expect(stopped()).rejects.toThrow("Fixture stop");
    expect(await getBotComputer(db, scope)).toMatchObject({ dirty: false, state: "running" });
    await expect(lifecycle.run({ ...runScope("interactive"), waitMs: 0 }, permit, async () => "answered")).resolves.toBe("answered");
  } finally {
    leave.open();
    await Promise.allSettled([work]);
  }
  expect(stops).not.toHaveBeenCalled();
  await expect(stopped()).rejects.toThrow("Fixture stop");
  expect(stops).toHaveBeenCalledOnce();
  expect(await getBotComputer(db, scope)).toMatchObject({ state: "stopped" });
});

postgresTest("the last slot has one winner, a waiting turn joins after release, and only the last dirty exit stops", async () => {
  const { db, scope, lifecycle, runScope, stops, sessions } = await setup();
  const entered = gate();
  const leave = gate();
  const first = lifecycle.run(runScope("interactive"), permit, async () => { entered.open(); await leave.wait; });
  await entered.wait;
  const started = gate();
  const failDirty = gate();
  const raceSlot = () => lifecycle.run({ ...runScope("interactive"), waitMs: 0 }, permit, async ({ markDirty }) => {
    started.open();
    await failDirty.wait;
    markDirty();
    throw new Error("Fixture operation failed");
  }).catch((error: unknown) => error);
  const contenders = [raceSlot(), raceSlot()];
  try {
    await started.wait;
    expect(await Promise.race(contenders)).toMatchObject({ name: "SandboxBusyError" });
    expect(await sessions()).toHaveLength(2);
    const removal = { ...scope, owner: crypto.randomUUID(), leaseMs: 60_000, now: new Date() };
    expect(await claimBotComputerForRemoval(db, removal)).toBe("busy");
    expect(await claimBotComputerForMaintenance(db, removal)).toBe("busy");
    expect(await claimIdleBotComputers(db, { ...removal, idleBefore: new Date(Date.now() + 1000), limit: 10 })).toEqual([]);
    const waiting = gate();
    const third = lifecycle.run({ ...runScope("interactive"), onAdmissionWait: (value) => { if (value) waiting.open(); } },
      permit, async () => "third completed");
    await waiting.wait;
    leave.open();
    await expect(third).resolves.toBe("third completed");
    expect(stops).not.toHaveBeenCalled();
    const peerReady = gate();
    const peerLeave = gate();
    const peer = lifecycle.run(runScope("interactive"), permit, async () => { peerReady.open(); await peerLeave.wait; });
    try {
      await peerReady.wait;
      failDirty.open();
      expect(await Promise.all(contenders)).toContainEqual(expect.objectContaining({ message: "Fixture operation failed" }));
      expect(await getBotComputer(db, scope)).toMatchObject({ dirty: true, state: "running" });
      expect(stops).not.toHaveBeenCalled();
    } finally {
      peerLeave.open();
      await peer;
    }
    expect(stops).toHaveBeenCalledOnce();
    expect(await getBotComputer(db, scope)).toMatchObject({ dirty: false, state: "stopped" });
  } finally {
    leave.open();
    failDirty.open();
    await Promise.allSettled([first, ...contenders]);
  }
});

postgresTest("expiry frees a slot without affecting another session's renewal", async () => {
  const { db, scope, sessions } = await setup();
  const now = new Date();
  const base = { ...scope, cliLimit: 2, lane: "interactive" as const, providerKind: "docker" as const, now };
  const thread = await createThread(db, scope);
  const { id: runId } = await createRun(db, { threadId: thread.id });
  const runLease = await claimRunLease(db, { ...scope, threadId: thread.id, runId, owner: crypto.randomUUID(), durationMs: 60_000 });
  if (!runLease || typeof runLease === "string") throw new Error("Expected run lease");
  const bootInput = { ...base, id: crypto.randomUUID(), leaseMs: 1000 };
  const boot = await admitBotComputerSession(db, bootInput);
  if (typeof boot === "string" || boot.kind !== "boot") throw new Error("Expected boot hold");
  await recordBotComputer(db, { ...scope, owner: boot.claim.owner, fence: boot.claim.fence, state: "running", providerRef: "fixture", now });
  await startBootedBotComputerSession(db, { ...bootInput, claim: boot.claim, sessionCapacity: 2 });
  const keep = await admitBotComputerSession(db, { ...base, id: crypto.randomUUID(), runId, leaseMs: 10_000 });
  if (typeof keep === "string" || keep.kind !== "session") throw new Error("Expected live session");
  const after = new Date(now.getTime() + 1000);
  const replacement = await admitBotComputerSession(db, { ...base, id: crypto.randomUUID(), leaseMs: 10_000, now: after });
  expect(replacement).toMatchObject({ kind: "session", session: { row: { fence: boot.claim.fence } } });
  expect((await sessions()).map(({ id }) => id)).not.toContain(bootInput.id);
  expect(await renewBotComputerSession(db, keep.session, { ...scope, runLease, leaseMs: 30_000,
    now: () => after, authorityExpiresAt: after.getTime() + 1000, signal })).toBe(after.getTime());
  expect((await sessions()).find(({ id }) => id === keep.session.id)?.leaseUntil.getTime()).toBe(after.getTime() + 30_000);
  await endBotComputerSession(db, keep.session, { dirty: false, now: after, stopLeaseMs: 60_000 });
});

postgresTest("an operation failure and a Stop leave an unrelated CLI session live", async () => {
  const { db, scope, lifecycle, runScope, stops, sessions } = await setup();
  const entered = gate();
  const leave = gate();
  const cli = lifecycle.run(runScope("background"), permit, async () => { entered.open(); await leave.wait; });
  try {
    await entered.wait;
    await expect(lifecycle.run(runScope("operation"), permit, async () => { throw new Error("Operation failed"); }))
      .rejects.toThrow("Operation failed");
    const controller = new AbortController();
    const stopScope = { ...runScope("interactive"), signal: controller.signal };
    await expect(lifecycle.run(stopScope, permit, async ({ context }) => {
      controller.abort(new Error("Stopped"));
      context.signal.throwIfAborted();
    })).rejects.toThrow("Stopped");
    expect(await sessions()).toMatchObject([{ lane: "background" }]);
    expect(await getBotComputer(db, scope)).toMatchObject({ dirty: false, state: "running" });
    expect(stops).not.toHaveBeenCalled();
  } finally {
    leave.open();
    await cli;
  }
});

postgresTest("an upgraded computer keeps its live legacy lease and the reaper recovers it at expiry", async () => {
  const scratch = await createScratchDatabase();
  onTestFinished(() => scratch.drop());
  await applyMigrationsBefore(scratch.handle, 191);
  const { db } = scratch.handle;
  const userId = crypto.randomUUID();
  const botId = crypto.randomUUID();
  const owner = crypto.randomUUID();
  const now = new Date();
  const expiry = new Date(now.getTime() + 60_000);
  await db.execute(sql`insert into users (id, email) values (${userId}, 'legacy@example.com')`);
  await db.execute(sql`insert into bots (id, user_id, name) values (${botId}, ${userId}, 'Legacy bot')`);
  await db.execute(sql`insert into bot_computers (user_id, bot_id, provider_kind, provider_ref, state, generation, fence, lease_owner, lease_until)
    values (${userId}, ${botId}, 'docker', 'legacy', 'running', 1, 5, ${owner}, ${expiry.toISOString()})`);
  await migrate(db, { migrationsFolder });
  expect(await getBotComputer(db, { userId, botId })).toMatchObject({ leaseOwner: owner, fence: 5, sessionCapacity: null });
  expect(await admitBotComputerSession(db, {
    userId, botId, id: crypto.randomUUID(), providerKind: "docker", lane: "interactive", cliLimit: 3, leaseMs: 60_000, now,
  })).toBe("busy");
  expect(await claimIdleBotComputers(db, {
    owner: crypto.randomUUID(), limit: 1, idleBefore: now, leaseMs: 60_000, now: expiry,
  })).toMatchObject([{ row: { botId, providerRef: "legacy", generation: 1, fence: 6, dirty: true } }]);
});

postgresTest.each(["web mode", "actor access"] as const)("%s revocation cuts all sessions of the affected computer", async (change) => {
  const { db, scope, lifecycle, runScope, stops, sessions } = await setup();
  const otherUser = crypto.randomUUID();
  await seedDevUser(db, { id: otherUser, email: `actor-${otherUser}@example.com` });
  const { id: otherBot } = await seedBot(db, { userId: otherUser });
  const other = { userId: otherUser, botId: otherBot, id: crypto.randomUUID(), now: new Date(),
    lane: "interactive" as const, cliLimit: 2, providerKind: "docker" as const, leaseMs: 60_000 };
  const otherBoot = await admitBotComputerSession(db, other);
  if (typeof otherBoot === "string" || otherBoot.kind !== "boot") throw new Error("Expected the other actor's boot hold");
  await recordBotComputer(db, { ...other, owner: otherBoot.claim.owner, fence: otherBoot.claim.fence,
    state: "running", providerRef: "other-fixture" });
  await startBootedBotComputerSession(db, { ...other, claim: otherBoot.claim, sessionCapacity: 2 });
  const release = gate();
  const open = () => {
    const ready = gate();
    const done = lifecycle.run(runScope("interactive"), permit, async () => { ready.open(); await release.wait; });
    return { ready: ready.wait, done };
  };
  const first = open();
  const second = open();
  try {
    await Promise.all([first.ready, second.ready]);
    const former = await getBotComputer(db, scope);
    if (change === "web mode") await putBotWebAccess(db, { ...scope, webAccess: false });
    else await revokeUserAccess(db, { userId: scope.userId, revokedBy: scope.userId });
    await expect(lifecycle.removeNow({ ...scope, revokeGeneration: former!.generation })).resolves.toBe("removed");
    expect(stops).toHaveBeenCalledWith(expect.anything(), expect.objectContaining({ revoke: true }), expect.anything());
    expect(await sessions()).toEqual([]);
    expect(await db.select().from(botComputerSessions).where(eq(botComputerSessions.id, other.id))).toHaveLength(1);
    if (change === "actor access") {
      await expect(lifecycle.run({ ...runScope("interactive"), waitMs: 0 }, permit, async () => {})).rejects.toThrow("the bot is gone");
    }
  } finally {
    release.open();
    await Promise.allSettled([first.done, second.done]);
  }
  expect(await getBotComputer(db, scope)).toMatchObject({ state: "stopped" });
});

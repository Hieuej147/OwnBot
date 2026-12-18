import { eq, sql } from "drizzle-orm";
import { migrate } from "drizzle-orm/postgres-js/migrator";
import { expect, onTestFinished, test, vi } from "vitest";
import { SandboxUnavailableError, type ActionPermit } from "@ownbot/adapter-kit";
import { DockerSandboxProvider } from "@ownbot/adapters";
import type { ComputerSessionLane } from "@ownbot/contracts";
import {
  admitBotComputerSession, botComputerSessions, claimBotComputerForMaintenance, claimBotComputerForRemoval,
  claimIdleBotComputers, claimRunLease, createRun, createThread, endBotComputerSession, getBotComputer,
  putBotWebAccess, recordBotComputer, renewBotComputerSession, revokeUserAccess, startBootedBotComputerSession,
} from "@ownbot/db";
import { applyMigrationsBefore, createScratchDatabase, migrationsFolder } from "@ownbot/db/migration-test-db";
import { seedBot, seedDevUser } from "@ownbot/db/test-seed";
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
  const boots = vi.spyOn(provider, "provision").mockImplementation(async ({ generation, join }) => ({
    id: "fixture", botId, kind: "docker", generation, providerRef: "fixture", fresh: !join, sessionCapacity: 2,
  }));
  const stops = vi.spyOn(provider, "stop").mockResolvedValue();
  vi.spyOn(provider, "prepare").mockResolvedValue();
  const lifecycle = createSandboxLifecycle({ db, provider, cliLimit: 2, deployment: "test", egressCeiling: new Set() });
  const runScope = (lane: ComputerSessionLane) => ({ ...scope, threadId: crypto.randomUUID(), runId: crypto.randomUUID(),
    ttlMs: 60_000, signal, lane });
  const sessions = () => db.select().from(botComputerSessions).where(eq(botComputerSessions.botId, botId));
  return { db, scope, boots, stops, lifecycle, runScope, sessions };
}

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

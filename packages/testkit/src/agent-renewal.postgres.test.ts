import { migrate } from "drizzle-orm/postgres-js/migrator";
import { eq } from "drizzle-orm";
import { expect, onTestFinished, test, vi } from "vitest";
import type { ActionPermit, AgentStdioSession } from "@ownbot/adapter-kit";
import { DockerSandboxProvider } from "@ownbot/adapters";
import type { SandboxAuthority } from "@ownbot/contracts";
import {
  admitBotComputerSession, archiveBot, botComputerSessions, claimBotComputer, claimRunLease, createRun, createThread, getBotComputer,
  hostBotGrants, recordBotComputer, renewBotComputerSession, startBootedBotComputerSession, requestRunStop, revokedAccess, runs, userRoles,
} from "@ownbot/db";
import { createScratchDatabase, migrationsFolder } from "@ownbot/db/migration-test-db";
import { seedBot, seedDevUser } from "@ownbot/db/test-seed";
import { openProviderProcess } from "@ownbot/runner/executor/provider-process.ts";
import { createSandboxLifecycle } from "@ownbot/runner/sandbox/lifecycle.ts";

const postgresTest = test.skipIf(process.env.VERIFY_DATABASE !== "1");
const permit = {} as ActionPermit;
const ttlMs = 1_000;
const workerOne = crypto.randomUUID();
const workerTwo = crypto.randomUUID();

async function fixture(hostedMember = false) {
  const scratch = await createScratchDatabase();
  onTestFinished(() => scratch.drop());
  const { db } = scratch.handle;
  await migrate(db, { migrationsFolder });
  const userId = crypto.randomUUID();
  const email = `actor-${userId}@example.com`;
  await seedDevUser(db, { id: userId, email });
  const { id: botId } = await seedBot(db, { userId });
  const ownerId = hostedMember ? crypto.randomUUID() : userId;
  if (hostedMember) {
    await seedDevUser(db, { id: ownerId, email: `actor-${ownerId}@example.com` });
    await db.insert(userRoles).values([{ userId: ownerId, role: "owner" }, { userId, role: "member" }]);
    await db.insert(hostBotGrants).values({ userId, botId });
  }
  const { id: threadId } = await createThread(db, { userId, botId });
  const { id: runId } = await createRun(db, { threadId });
  const scope = { userId, botId, threadId, runId };
  const runLease = await claimRunLease(db, { ...scope, owner: workerOne, durationMs: 60_000 });
  if (!runLease || typeof runLease === "string") throw new Error("Expected a live run lease");
  const claim = (owner: string, now: Date) => claimBotComputer(db, { ...scope, owner, now, providerKind: "docker", leaseMs: ttlMs + 30_000 });
  return { db, scope, runLease, claim, email, ownerId };
}

postgresTest("only the live run and matching session can renew until its authority expires", async () => {
  const { db, scope, runLease } = await fixture();
  const start = Date.now();
  const admission = {
    ...scope, id: workerOne, now: new Date(start), providerKind: "docker" as const,
    lane: "interactive" as const, cliLimit: 3, leaseMs: ttlMs + 30_000,
  };
  const boot = await admitBotComputerSession(db, admission);
  if (typeof boot === "string" || boot.kind !== "boot") throw new Error("Expected a boot hold");
  await recordBotComputer(db, { ...scope, owner: boot.claim.owner, fence: boot.claim.fence,
    state: "running", providerRef: "fixture", now: new Date(start) });
  const session = await startBootedBotComputerSession(db, { ...admission, claim: boot.claim, sessionCapacity: 3 });
  if (!session) throw new Error("Expected a computer session");
  const renewal = {
    ...scope, runLease, leaseMs: ttlMs + 30_000, authorityExpiresAt: start + ttlMs,
    now: () => new Date(start + 500), signal: new AbortController().signal,
  };
  for (const invalid of [
    { ...session, id: workerTwo },
    { ...session, row: { ...session.row, fence: session.row.fence + 1 } },
    { ...session, row: { ...session.row, generation: session.row.generation + 1 } },
  ]) expect(await renewBotComputerSession(db, invalid, renewal)).toBeUndefined();
  expect(await renewBotComputerSession(db, session, { ...renewal,
    runLease: { ...runLease, fence: runLease.fence + 1 } })).toBeUndefined();
  expect(await renewBotComputerSession(db, session, renewal)).toBe(start + 500);
  const [held] = await db.select().from(botComputerSessions).where(eq(botComputerSessions.id, session.id));
  expect(held?.leaseUntil).toEqual(new Date(start + 500 + renewal.leaseMs));
  expect(await getBotComputer(db, scope)).toMatchObject({ leaseUntil: null, leaseOwner: null });
  expect(await renewBotComputerSession(db, session, { ...renewal, now: () => new Date(renewal.authorityExpiresAt) })).toBeUndefined();
});

async function sessionLease(setup: Awaited<ReturnType<typeof fixture>>) {
  const [row] = await setup.db.select().from(botComputerSessions).where(eq(botComputerSessions.runId, setup.scope.runId));
  return row?.leaseUntil;
}

function gate<T>() {
  let open!: (value: T) => void;
  const wait = new Promise<T>((resolve) => { open = resolve; });
  return { open, wait };
}

function startSession({ db, scope, runLease }: Awaited<ReturnType<typeof fixture>>, renewAuthority?: AgentStdioSession["renewAuthority"]) {
  vi.useFakeTimers({ toFake: ["Date", "setTimeout", "clearTimeout"] });
  const launched = gate<SandboxAuthority>();
  const exit = gate<boolean>();
  const stopped = vi.fn(() => exit.open(false));
  const stdio: AgentStdioSession = {
    events: (async function* () { yield { type: "exit", code: await exit.wait ? 0 : null, clean: true } as const; })(),
    writeStdin: async () => {}, answerRelay: async () => {}, closeStdin: async () => exit.open(true),
    stop: stopped, renewAuthority,
  };
  const provider = new DockerSandboxProvider({ supervisorUrl: "http://127.0.0.1:4300", supervisorToken: "s".repeat(40) });
  vi.spyOn(provider, "provision").mockImplementation(async ({ generation }) => ({
    id: "fixture", botId: scope.botId, kind: "docker", providerRef: "fixture", generation, fresh: true,
  }));
  vi.spyOn(provider, "prepare").mockResolvedValue();
  vi.spyOn(provider, "stop").mockResolvedValue();
  vi.spyOn(provider, "openAgentStdio").mockResolvedValue(stdio);
  const lifecycle = createSandboxLifecycle({ db, provider, deployment: "test", egressCeiling: new Set() });
  const stop = new AbortController();
  const runScope = { ...scope, runLease, signal: stop.signal, ttlMs, lane: "interactive" as const };
  const done = lifecycle.run({ ...runScope, profile: "agent" }, permit, async (session) => {
    const connection = await session.provider.openAgentStdio!(session.computer, { profile: "fake" }, permit, session.context);
    session.keepAgentAlive!(connection);
    const process = await openProviderProcess(connection);
    launched.open(session.context.authority);
    return process.result;
  });
  onTestFinished(async () => {
    stop.abort();
    exit.open(false);
    vi.useRealTimers();
    await done.catch(() => {});
  });
  const reuse = () => lifecycle.run({ ...runScope, reuseAgent: true }, permit, async ({ context }) => context.authority);
  return { launched: Promise.race([launched.wait, done.then(() => { throw new Error("Session closed before opening"); })]), done, reuse, exit, stopped };
}

postgresTest("a fake CLI retries a transient failure and completes beyond the original authority", async () => {
  const setup = await fixture();
  const attempted = gate<void>();
  const renewed = gate<{ authority: SandboxAuthority; leaseUntil: number | undefined }>();
  const send = vi.fn<NonNullable<AgentStdioSession["renewAuthority"]>>()
    .mockImplementationOnce(async () => { attempted.open(); throw new Error("Temporary transport failure"); })
    .mockImplementationOnce(async (authority) => {
      const leaseUntil = await sessionLease(setup);
      renewed.open({ authority, leaseUntil: leaseUntil?.getTime() });
      return true;
    });
  const session = startSession(setup, send);
  const initial = await session.launched;
  await vi.advanceTimersByTimeAsync(500);
  await attempted.wait;
  await vi.advanceTimersByTimeAsync(250);
  const { authority, leaseUntil } = await renewed.wait;
  expect(leaseUntil).toBe(authority.expiresAt + 30_000);
  await vi.advanceTimersByTimeAsync(251);
  expect(Date.now()).toBeGreaterThan(initial.expiresAt);
  expect(await session.reuse()).toMatchObject({ expiresAt: authority.expiresAt, fence: initial.fence, generation: initial.generation });
  expect(session.stopped).not.toHaveBeenCalled();
  expect(send).toHaveBeenCalledTimes(2);
  session.exit.open(true);
  expect(await session.done).toEqual({ code: 0, clean: true });
});

postgresTest.each(["lost computer claim", "lost run lease", "stop requested", "member revoked", "bot archived"] as const)(
  "%s stops renewal without sending an authority", async (reason) => {
    const setup = await fixture(reason === "member revoked");
    const { db, scope } = setup;
    const send = vi.fn(async () => true);
    const session = startSession(setup, send);
    await session.launched;
    if (reason === "lost computer claim") {
      const leaseUntil = await sessionLease(setup);
      expect(await setup.claim(workerTwo, leaseUntil!)).toMatchObject({ owner: workerTwo });
    } else if (reason === "lost run lease") {
      await db.update(runs).set({ leaseOwner: workerTwo }).where(eq(runs.id, scope.runId));
    } else if (reason === "stop requested") {
      expect(await requestRunStop(db, { userId: scope.userId, threadId: scope.threadId, runId: scope.runId })).toBe("requested");
    } else if (reason === "member revoked") {
      await db.insert(revokedAccess).values({ email: setup.email, revokedBy: setup.ownerId });
    } else {
      await archiveBot(db, scope);
    }
    await vi.advanceTimersByTimeAsync(500);
    await session.done;
    expect(session.stopped).toHaveBeenCalledOnce();
    expect(send).not.toHaveBeenCalled();
  },
);

postgresTest("a legacy session receives no renewal and its computer lease stays unchanged", async () => {
  const setup = await fixture();
  const session = startSession(setup);
  await session.launched;
  const initial = await sessionLease(setup);
  await vi.advanceTimersByTimeAsync(750);
  expect(await sessionLease(setup)).toEqual(initial);
  expect(session.stopped).not.toHaveBeenCalled();
  session.exit.open(true);
  expect(await session.done).toEqual({ code: 0, clean: true });
});

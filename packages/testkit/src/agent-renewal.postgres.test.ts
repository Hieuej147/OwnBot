import { migrate } from "drizzle-orm/postgres-js/migrator";
import { eq } from "drizzle-orm";
import { expect, onTestFinished, test, vi } from "vitest";
import type { ActionPermit, AgentStdioSession } from "@ownbot/adapter-kit";
import { DockerSandboxProvider } from "@ownbot/adapters";
import type { SandboxAuthority } from "@ownbot/contracts";
import {
  archiveBot, claimBotComputer, claimRunLease, createRun, createThread, getBotComputer,
  hostBotGrants, recordBotComputer, renewBotComputerLease, requestRunStop, revokedAccess, runs, userRoles,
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

postgresTest("only the live run and computer holder can renew, and another worker can claim after the renewed lease expires", async () => {
  const { db, scope, runLease, claim } = await fixture();
  const start = Date.now();
  const first = await claim(workerOne, new Date(start));
  if (typeof first === "string") throw new Error("Expected a computer claim");
  const holder = { ...scope, owner: first.owner, fence: first.fence, generation: first.row.generation };
  await recordBotComputer(db, { ...holder, state: "running", providerRef: "fixture", now: new Date(start) });
  const renewal = {
    ...holder, runLease, leaseMs: ttlMs + 30_000, authorityExpiresAt: start + ttlMs,
    now: () => new Date(start + 500), signal: new AbortController().signal,
  };
  for (const invalid of [{ owner: workerTwo }, { fence: first.fence + 1 }, { generation: first.row.generation + 1 },
    { runLease: { ...runLease, fence: runLease.fence + 1 } }]) {
    expect(await renewBotComputerLease(db, { ...renewal, ...invalid })).toBeUndefined();
  }
  expect(await renewBotComputerLease(db, renewal)).toBe(start + 500);
  const expiresAt = start + 500 + renewal.leaseMs;
  expect(await getBotComputer(db, scope)).toMatchObject({
    leaseUntil: new Date(expiresAt), leaseOwner: first.owner, fence: first.fence, generation: first.row.generation,
  });
  // Simulate worker death by advancing the claim clock without a release or further heartbeat.
  expect(await claim(workerTwo, new Date(start + renewal.leaseMs))).toBe("busy");
  expect(await renewBotComputerLease(db, { ...renewal, now: () => new Date(expiresAt), authorityExpiresAt: expiresAt + 1 })).toBeUndefined();
  expect(await claim(workerTwo, new Date(expiresAt))).toMatchObject({ owner: workerTwo, fence: first.fence + 1 });
  expect(await renewBotComputerLease(db, renewal)).toBeUndefined();
});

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
  const runScope = { ...scope, runLease, signal: stop.signal, ttlMs };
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
      const held = await getBotComputer(setup.db, setup.scope);
      renewed.open({ authority, leaseUntil: held?.leaseUntil?.getTime() });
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
    const held = await getBotComputer(db, scope);
    if (reason === "lost computer claim") {
      expect(await setup.claim(workerTwo, held!.leaseUntil!)).toMatchObject({ owner: workerTwo });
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
  const initial = await getBotComputer(setup.db, setup.scope);
  await vi.advanceTimersByTimeAsync(750);
  expect(await getBotComputer(setup.db, setup.scope)).toMatchObject({ leaseUntil: initial!.leaseUntil });
  expect(session.stopped).not.toHaveBeenCalled();
  session.exit.open(true);
  expect(await session.done).toEqual({ code: 0, clean: true });
});

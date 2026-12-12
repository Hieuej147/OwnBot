import { FakeSandboxProvider } from "@ownbot/adapters";
import type { Db } from "@ownbot/db";
import { expect, test, vi } from "vitest";
import { createSandboxTools } from "../tools/builtin/sandbox.ts";
import type { ToolCallContext } from "../tools/types.ts";
import { createSandboxLifecycle, SandboxBusyError } from "./lifecycle.ts";

const storage = vi.hoisted(() => ({
  beginBotComputerStop: vi.fn(),
  claimBotComputer: vi.fn(),
  checkpointBotComputerWorkspace: vi.fn(),
  markBotComputerWorkspacePending: vi.fn(),
  getAccessibleBot: vi.fn(async (_db: Db, scope: { userId: string; botId: string }): Promise<{
    id: string; userId: string; webAccess: boolean; runtimeKind: string; memberEdited?: boolean; memberPrivate?: boolean;
  }> => ({ id: scope.botId, userId: "owner", webAccess: false, runtimeKind: "agui_remote" })),
  releaseBotComputer: vi.fn(async (_db: Db, _scope: { botId: string; fence: number }) => true),
}));
vi.mock("@ownbot/db", () => ({
  ...storage,
  getBotSandboxEgress: async () => null,
  getHostOwnerId: vi.fn(async () => "owner"),
  hasSharedCliAccess: vi.fn(async () => false),
  recordBotComputer: async () => true,
}));

test("read tools skip checkpoint writes, and a failed checkpoint is retried under the next fence", async () => {
  let pending = false;
  let fence = 0;
  storage.claimBotComputer.mockImplementation(async (_db: Db, { owner }: { owner: string }) => ({
    owner, fence: ++fence, row: { generation: 1, workspacePending: pending },
  }));
  storage.markBotComputerWorkspacePending.mockImplementation(async () => { pending = true; return true; });
  storage.checkpointBotComputerWorkspace.mockRejectedValueOnce(new Error("Database unavailable")).mockImplementationOnce(async () => {
    pending = false;
    return true;
  });
  const provider = new FakeSandboxProvider();
  const lifecycle = createSandboxLifecycle({ db: {} as Db, provider, deployment: "test", egressCeiling: new Set() });
  const tools = createSandboxTools(lifecycle);
  const scope: ToolCallContext = {
    toolCallId: "test-call",
    userId: "owner", botId: "bot", threadId: "thread", runId: "run", initiator: "person", db: {} as Db, now: () => new Date(),
    signal: new AbortController().signal, redeem: () => {},
  };
  const execute = (name: string, args: object) => tools.find((tool) => tool.name === name)!.execute(args, {} as never, scope);

  await execute("list_files", {});
  expect(storage.markBotComputerWorkspacePending).not.toHaveBeenCalled();
  expect(storage.checkpointBotComputerWorkspace).not.toHaveBeenCalled();
  await expect(execute("write_file", { path: "fixture.txt", content: "file" })).resolves.toMatchObject({ bytes: 4 });
  expect(pending).toBe(true);
  expect(storage.markBotComputerWorkspacePending).toHaveBeenCalledExactlyOnceWith(expect.anything(), expect.objectContaining({ fence: 2, generation: 1 }));
  await execute("list_files", {});
  expect(pending).toBe(false);
  expect(storage.checkpointBotComputerWorkspace.mock.calls.map(([, claim]) => claim.fence)).toEqual([2, 3]);
  expect(provider.files("bot").get("fixture.txt")).toBe("file");
});

test("shared bot workspaces keep each person's files across turns", async () => {
  const provider = new FakeSandboxProvider();
  storage.claimBotComputer.mockImplementation(async (_db: Db, { owner }: { owner: string }) => ({
    owner, fence: 1, row: { generation: 1, workspacePending: false },
  }));
  storage.markBotComputerWorkspacePending.mockResolvedValue(true);
  storage.checkpointBotComputerWorkspace.mockResolvedValue(true);
  const lifecycle = createSandboxLifecycle({ db: {} as Db, provider, deployment: "test", egressCeiling: new Set() });
  const tools = createSandboxTools(lifecycle);
  const execute = (userId: string, tool: string, args: object) => tools.find(({ name }) => name === tool)!.execute(args, {} as never, {
    userId, toolCallId: crypto.randomUUID(), botId: "bot", threadId: crypto.randomUUID(), runId: crypto.randomUUID(),
    initiator: "person", db: {} as Db, now: () => new Date(), signal: new AbortController().signal, redeem: () => {},
  });
  for (const userId of ["owner", "member-one", "member-two"]) {
    await expect(execute(userId, "list_files", {})).resolves.toMatchObject({ entries: [] });
    await execute(userId, "write_file", { path: "identity.txt", content: userId });
  }
  for (const userId of ["owner", "member-one", "member-two"]) {
    await expect(execute(userId, "read_file", { path: "identity.txt" })).resolves.toMatchObject({ content: userId });
  }
});

test("an operation with waitMs takes the computer once another one leaves it, stops on abort, and one without fails at once", async () => {
  vi.useFakeTimers();
  try {
    let busy = true;
    storage.claimBotComputer.mockReset().mockImplementation(async (_db: Db, { owner }: { owner: string }) => busy
      ? "busy" : { owner, fence: 1, row: { generation: 1, workspacePending: false } });
    const lifecycle = createSandboxLifecycle({ db: {} as Db, provider: new FakeSandboxProvider(), deployment: "test", egressCeiling: new Set() });
    const run = (waitMs?: number, signal = new AbortController().signal) => lifecycle.run(
      { userId: "owner", botId: "bot", threadId: "thread", runId: "run", signal, ttlMs: 1_000, ...(waitMs ? { waitMs } : {}) },
      {} as never, async () => "ran");

    await expect(run()).rejects.toThrow(SandboxBusyError);
    const limited = expect(run(600)).rejects.toThrow(SandboxBusyError);
    await vi.advanceTimersByTimeAsync(1_000);
    await limited;

    const controller = new AbortController();
    const stopped = expect(run(60_000, controller.signal)).rejects.toThrow("aborted");
    await vi.advanceTimersByTimeAsync(300);
    controller.abort();
    await vi.advanceTimersByTimeAsync(300);
    await stopped;

    const waiting = run(60_000);
    await vi.advanceTimersByTimeAsync(1_000);
    busy = false;
    await vi.advanceTimersByTimeAsync(300);
    await expect(waiting).resolves.toBe("ran");
  } finally {
    vi.useRealTimers();
  }
});

test("team partners acquire and release by bot, and an expired holder cannot stop its replacement", async () => {
  let time = 100_000;
  const leases = new Map<string, { fence: number; expiresAt: number }>();
  storage.claimBotComputer.mockReset().mockImplementation(async (_db: Db, input: { botId: string; owner: string; now: Date; leaseMs: number }) => {
    const previous = leases.get(input.botId);
    const claimedAt = input.now.getTime();
    if (previous && previous.expiresAt > claimedAt) return "busy";
    const fence = (previous?.fence ?? 0) + 1;
    leases.set(input.botId, { fence, expiresAt: claimedAt + input.leaseMs });
    return { owner: input.owner, fence, row: { generation: 1, workspacePending: false } };
  });
  storage.releaseBotComputer.mockImplementation(async (_db, { botId, fence }) => {
    const lease = leases.get(botId);
    if (lease?.fence !== fence) return false;
    lease.expiresAt = time;
    return true;
  });
  storage.beginBotComputerStop.mockResolvedValue({ status: "lost" });

  const provider = new FakeSandboxProvider();
  const provision = vi.spyOn(provider, "provision");
  const lifecycle = createSandboxLifecycle({ db: {} as Db, provider, deployment: "test", egressCeiling: new Set(), computerMode: "team", now: () => new Date(time) });
  const run = (botId: string, operation: Parameters<typeof lifecycle.run>[2]) => lifecycle.run(
    { userId: "owner", botId, threadId: "thread", runId: "run", signal: new AbortController().signal, ttlMs: 1_000 }, {} as never, operation,
  );
  let startOperation!: () => void;
  let finishOperation!: () => void;
  const entered = new Promise<void>((resolve) => { startOperation = resolve; });
  const finish = new Promise<void>((resolve) => { finishOperation = resolve; });
  const first = run("a", async ({ markDirty }) => {
    startOperation();
    await finish;
    markDirty();
  });
  try {
    await entered;
    await expect(run("a", async () => {})).rejects.toThrow(SandboxBusyError);
    await run("b", async () => {});
    await run("b", async ({ context }) => expect(context.authority.fence).toBe(2));
    expect(provision.mock.calls[0]?.[0].teamKey).toMatch(/^[0-9a-f]{64}$/);
    expect(provision.mock.calls[1]?.[0].teamKey).toBe(provision.mock.calls[0]?.[0].teamKey);
    expect(provision.mock.calls[1]?.[0].ownerKey).not.toBe(provision.mock.calls[0]?.[0].ownerKey);

    time += 31_000;
    await run("a", async ({ context }) => {
      finishOperation();
      await first;
      expect(context.authority.fence).toBe(2);
      expect(leases.get("a")?.expiresAt).toBeGreaterThan(time);
      expect(provider.calls.some((call) => call.method === "stop")).toBe(false);
    });
    expect(leases.get("a")?.expiresAt).toBe(time);
  } finally {
    finishOperation();
    await first;
    storage.releaseBotComputer.mockReset().mockResolvedValue(true);
  }
});

test("Team mounts shared storage for every admitted actor, including on a member's own bot", async () => {
  storage.claimBotComputer.mockReset().mockResolvedValue({ fence: 1, row: { generation: 1, workspacePending: false } });
  storage.getAccessibleBot
    .mockResolvedValueOnce({ id: "cli", userId: "owner", webAccess: false, runtimeKind: "cli" })
    .mockResolvedValueOnce({ id: "remote", userId: "owner", webAccess: false, runtimeKind: "agui_remote" })
    .mockResolvedValueOnce({ id: "personal", userId: "member", webAccess: false, runtimeKind: "cli", memberPrivate: true })
    .mockResolvedValueOnce({ id: "edited", userId: "owner", webAccess: true, runtimeKind: "agui_remote", memberEdited: true });
  const provider = new FakeSandboxProvider();
  const provision = vi.spyOn(provider, "provision");
  const lifecycle = createSandboxLifecycle({ db: {} as Db, provider, deployment: "test", egressCeiling: new Set(), computerMode: "team" });
  const run = (userId: string, botId: string, agentProvider?: string) => lifecycle.run(
    { userId, botId, threadId: "thread", runId: "run", signal: new AbortController().signal, ttlMs: 1_000,
      ...(agentProvider ? { agentProvider, profile: "agent" as const } : {}) }, {} as never, async () => {},
  );
  await run("owner", "cli", "pi");
  await run("member", "remote");
  await run("member", "personal", "pi");
  await run("owner", "edited");
  const [owner, member, personal, edited] = provision.mock.calls.map(([request]) => request);
  expect(owner).toMatchObject({ teamKey: expect.any(String), teamShared: true, agentProvider: "pi" });
  expect(member).toMatchObject({ teamKey: owner?.teamKey, teamShared: true, sharedWorkspace: true });
  expect(personal).toMatchObject({ teamKey: owner?.teamKey, teamShared: true, agentProvider: "pi" });
  expect(edited).not.toHaveProperty("teamKey");
  expect(edited).not.toHaveProperty("teamShared");

  storage.claimBotComputer.mockResolvedValueOnce("not_found");
  await expect(run("member", "remote")).rejects.toThrow("the bot is gone");
  expect(provision).toHaveBeenCalledTimes(4);
});

import { FakeSandboxProvider } from "@ownbot/adapters";
import type { Db } from "@ownbot/db";
import { beforeEach, expect, test, vi } from "vitest";
import { createSandboxTools } from "../tools/builtin/sandbox.ts";
import type { ToolCallContext } from "../tools/types.ts";
import { createSandboxLifecycle, SandboxBusyError } from "./lifecycle.ts";

const storage = vi.hoisted(() => ({
  beginBotComputerStop: vi.fn(),
  admitBotComputerSession: vi.fn(),
  endBotComputerSession: vi.fn(),
  markSessionWorkspacePending: vi.fn(),
  getAccessibleBot: vi.fn(async (_db: Db, scope: { userId: string; botId: string }): Promise<{
    id: string; userId: string; webAccess: boolean; runtimeKind: string; provider?: string; memberEdited?: boolean; memberPrivate?: boolean;
  }> => ({ id: scope.botId, userId: "owner", webAccess: false, runtimeKind: "agui_remote" })),
  releaseBotComputer: vi.fn(async (_db: Db, _scope: { botId: string; fence: number }) => true),
  getMemberWebAccess: vi.fn(async () => false),
  hasSharedCliAccess: vi.fn(async () => false),
}));
vi.mock("@ownbot/db", () => ({
  ...storage,
  getBotSandboxEgress: async () => null,
  getHostOwnerId: vi.fn(async () => "owner"),
  recordBotComputer: async () => true,
}));

function admitted(input: { id: string; userId?: string; botId?: string }) {
  return { kind: "session", session: { id: input.id, row: {
    userId: input.userId, botId: input.botId, fence: 1, generation: 1, sessionCapacity: 3,
  } } };
}

beforeEach(() => {
  storage.admitBotComputerSession.mockReset().mockImplementation(async (_db: Db, input: Parameters<typeof admitted>[0]) => admitted(input));
  storage.endBotComputerSession.mockReset().mockResolvedValue(undefined);
  storage.markSessionWorkspacePending.mockReset().mockResolvedValue(true);
});

test("read tools skip checkpoint writes, and a failed checkpoint is retried when the next session ends", async () => {
  let pending = false;
  storage.markSessionWorkspacePending.mockImplementation(async () => { pending = true; return true; });
  storage.endBotComputerSession.mockResolvedValueOnce(undefined).mockRejectedValueOnce(new Error("Database unavailable")).mockImplementationOnce(async () => {
    pending = false;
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
  expect(storage.markSessionWorkspacePending).not.toHaveBeenCalled();
  expect(storage.endBotComputerSession).toHaveBeenCalledTimes(1);
  await expect(execute("write_file", { path: "fixture.txt", content: "file" })).resolves.toMatchObject({ bytes: 4 });
  expect(pending).toBe(true);
  expect(storage.markSessionWorkspacePending).toHaveBeenCalledExactlyOnceWith(expect.anything(), expect.objectContaining({ row: expect.objectContaining({ fence: 1, generation: 1 }) }), expect.anything());
  await execute("list_files", {});
  expect(pending).toBe(false);
  expect(storage.endBotComputerSession.mock.calls.map(([, claim]) => claim.row.fence)).toEqual([1, 1, 1]);
  expect(provider.files("bot").get("fixture.txt")).toBe("file");
});

test("shared bot workspaces keep each person's files across turns", async () => {
  const provider = new FakeSandboxProvider();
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
    storage.admitBotComputerSession.mockImplementation(async (_db: Db, input: Parameters<typeof admitted>[0]) => busy ? "busy" : admitted(input));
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

test("an OwnBot shell operation joins the member computer without replacing its agent profile", async () => {
  storage.getAccessibleBot.mockResolvedValueOnce({
    id: "personal", userId: "member", webAccess: false, runtimeKind: "cli", memberPrivate: true,
  });
  const provider = new FakeSandboxProvider();
  const provision = vi.spyOn(provider, "provision");
  const lifecycle = createSandboxLifecycle({ db: {} as Db, provider, deployment: "test", egressCeiling: new Set() });
  await lifecycle.run({
    userId: "member", botId: "personal", threadId: "thread", runId: "run", ttlMs: 1_000,
    signal: new AbortController().signal, profile: "tool",
  }, {} as never, async () => {});
  const request = provision.mock.calls[0]![0];
  expect(request).toMatchObject({ join: true, memberComputer: true });
  expect(request).not.toHaveProperty("profile");
});

test("Team mounts shared storage only for the owner and keeps personal bot storage private", async () => {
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
  await run("member", "personal");
  await run("owner", "edited");
  const [owner, member, personal, edited] = provision.mock.calls.map(([request]) => request);
  expect(owner).toMatchObject({ teamKey: expect.any(String), teamShared: true, agentProvider: "pi" });
  expect(member).toMatchObject({ sharedWorkspace: true });
  for (const request of [member, personal]) {
    expect(request).not.toHaveProperty("teamKey");
    expect(request).not.toHaveProperty("teamShared");
  }
  expect(personal).not.toHaveProperty("agentProvider");
  expect(edited).not.toHaveProperty("teamKey");
  expect(edited).not.toHaveProperty("teamShared");

  storage.admitBotComputerSession.mockResolvedValueOnce("not_found");
  await expect(run("member", "remote")).rejects.toThrow("the bot is gone");
  expect(provision).toHaveBeenCalledTimes(4);
});

test("a shared key launch still requires Team mode", async () => {
  storage.getAccessibleBot.mockResolvedValueOnce({
    id: "shared", userId: "owner", webAccess: false, runtimeKind: "cli", provider: "claude",
  });
  const provider = new FakeSandboxProvider();
  const provision = vi.spyOn(provider, "provision");
  const lifecycle = createSandboxLifecycle({ db: {} as Db, provider, deployment: "test", egressCeiling: new Set(), computerMode: "private" });
  await expect(lifecycle.run({
    userId: "member", botId: "shared", threadId: "thread", runId: "run", signal: new AbortController().signal,
    ttlMs: 1_000, profile: "agent", agentProvider: "claude", hostShared: true,
  }, {} as never, async () => {})).rejects.toThrow("the bot provider is unavailable");
  expect(provision).not.toHaveBeenCalled();
});

test("a shared run on a member-edited bot uses the Team key without mounting Team storage", async () => {
  storage.getAccessibleBot.mockResolvedValueOnce({
    id: "edited", userId: "owner", webAccess: false, runtimeKind: "cli", provider: "claude", memberEdited: true,
  });
  storage.hasSharedCliAccess.mockResolvedValueOnce(true);
  const provider = new FakeSandboxProvider();
  const provision = vi.spyOn(provider, "provision");
  const lifecycle = createSandboxLifecycle({ db: {} as Db, provider, deployment: "test", egressCeiling: new Set(), computerMode: "team" });
  const request = {
    userId: "member", botId: "edited", threadId: "thread", runId: "run", signal: new AbortController().signal,
    ttlMs: 1_000, profile: "agent", agentProvider: "claude", hostShared: true, skills: [],
  } as const;
  await lifecycle.run(request, {} as never, async () => {});
  expect(provision.mock.calls[0]?.[0]).toMatchObject({ teamKey: expect.any(String), agentProvider: "claude" });
  expect(provision.mock.calls[0]?.[0].teamShared).toBeFalsy();
});

test.each([
  { grant: false, webAccess: true, mode: undefined },
  { grant: true, webAccess: false, mode: undefined },
  { grant: true, webAccess: true, mode: "open" },
])("private bot Web egress with grant $grant and toggle $webAccess", async ({ grant, webAccess, mode }) => {
  const userId = "d220bf37-b424-4394-9587-1b5183db6f40";
  const botId = crypto.randomUUID();
  storage.getAccessibleBot.mockResolvedValueOnce({ id: botId, userId, webAccess, runtimeKind: "agui_remote", memberPrivate: true });
  storage.getMemberWebAccess.mockReset().mockResolvedValue(grant);
  const provider = new FakeSandboxProvider();
  const provision = vi.spyOn(provider, "provision");
  const lifecycle = createSandboxLifecycle({ db: {} as Db, provider, deployment: "test", egressCeiling: new Set() });
  await lifecycle.run({ userId, botId, threadId: crypto.randomUUID(), runId: crypto.randomUUID(),
    signal: new AbortController().signal, ttlMs: 1_000 }, {} as never, async () => {});
  const egress = provision.mock.calls[0]?.[0].egress;
  expect(egress).toMatchObject({ memberUserId: userId });
  expect(egress?.mode).toBe(mode);
});

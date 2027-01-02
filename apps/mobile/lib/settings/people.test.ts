import type { BotRecord } from "@ownbot/contracts";
import { expect, test } from "vitest";
import { changePersonAccess, leaveHost, listPeople, revokePersonSession, setSharedProviderQuota } from "./api";
import { leftHost, memberBotChoices, teamKeyQuota } from "./people";
import { personDetail } from "./text";

const PERSON = "11111111-1111-4111-8111-111111111111";
const REMOTE = "22222222-2222-4222-8222-222222222222";
const CLAUDE = "33333333-3333-4333-8333-333333333333";
const CURSOR = "44444444-4444-4444-8444-444444444444";
const PRIVATE = "55555555-5555-4555-8555-555555555555";

const bot = (id: string, name: string, runtime: object, memberPrivate = false) => ({ id, name, runtime, memberPrivate }) as unknown as BotRecord;
const bots = [
  bot(REMOTE, "Research Lead", { kind: "remote" }),
  bot(CLAUDE, "Claude helper", { kind: "cli", provider: "claude" }),
  bot(CURSOR, "Cursor helper", { kind: "cli", provider: "cursor" }),
  bot(PRIVATE, "Member draft", { kind: "cli", provider: "claude" }, true),
];
const access = { bots: [REMOTE, CLAUDE], botLevels: [{ botId: CLAUDE, level: "manage" as const }], mcpServers: [] };

test("bot choices skip member-private bots and read the stored level", () => {
  const choices = memberBotChoices(bots, access, { owner: true, acknowledged: true });
  expect(choices.map(({ name, level }) => [name, level])).toEqual([["Research Lead", "chat"], ["Claude helper", "manage"], ["Cursor helper", "none"]]);
});

test("a provider bot needs the owner and accepted terms, and a provider without sharing stays locked", () => {
  const locked = (options: { owner: boolean; acknowledged: boolean }) => memberBotChoices(bots, access, options).map(({ locked }) => locked);
  expect(locked({ owner: true, acknowledged: true })).toEqual([false, false, true]);
  expect(locked({ owner: true, acknowledged: false })).toEqual([false, true, true]);
  expect(locked({ owner: false, acknowledged: true })).toEqual([false, true, true]);
  const [, claude, cursor] = memberBotChoices(bots, access, { owner: true, acknowledged: false });
  expect(claude!.note).toMatch(/Anthropic’s API terms/);
  expect(cursor!.note).toBe("Sharing unavailable");
  expect(memberBotChoices(bots, access, { owner: false, acknowledged: false })[1]!.note).toBeUndefined();
});

test("Team key limits treat an empty field as no limit and refuse numbers out of range", () => {
  const limits = (daily: string, concurrent: string, tokens = "", cost = "", provider: "claude" | "codex" = "claude") =>
    teamKeyQuota(provider, { daily, concurrent, tokens, cost });
  expect(limits("", " ")).toEqual({ dailyRunLimit: null, concurrentRunLimit: null, dailyTokenLimit: null, dailyCostLimitUsd: null });
  expect(limits("25", "2", "50000", "1.5")).toEqual({ dailyRunLimit: 25, concurrentRunLimit: 2, dailyTokenLimit: 50_000, dailyCostLimitUsd: 1.5 });
  expect(limits("0", "")).toBeUndefined();
  expect(limits("", "101")).toBeUndefined();
  expect(limits("1.5", "")).toBeUndefined();
  expect(limits("ten", "")).toBeUndefined();
  expect(limits("", "", "0")).toBeUndefined();
  expect(limits("", "", "", "0.001")).toBeUndefined();
  // Codex reports no cost, so its form has no cost field and never sends one.
  expect(limits("", "", "10", "5", "codex")).toEqual({ dailyRunLimit: null, concurrentRunLimit: null, dailyTokenLimit: 10 });
});


test("a person's row says whether they ever signed in", () => {
  const person = { id: PERSON, email: "member@example.test", name: "Sample Member", role: "member" as const, configuredAdmin: false, revoked: false, createdAt: "2027-01-01T00:00:00.000Z" };
  expect(personDetail({ ...person, lastSignedInAt: null })).toBe("Member · member@example.test · Never signed in");
  expect(personDetail({ ...person, revoked: true, lastSignedInAt: "2027-01-02T08:00:00.000Z" })).toMatch(/^Removed · member@example\.test · Last sign-in /);
});

type Call = { path: string; method: string; body: unknown };
function recorder(response = () => new Response(null, { status: 204 })) {
  const calls: Call[] = [];
  const request = async (path: string, init?: RequestInit) => {
    calls.push({ path, method: init?.method ?? "GET", body: typeof init?.body === "string" ? JSON.parse(init.body) : undefined });
    return response();
  };
  return { calls, request };
}

test("access changes put a level or grant and delete what is taken away", async () => {
  const { calls, request } = recorder();
  await changePersonAccess(request, PERSON, { kind: "bots", id: CLAUDE, level: "manage", acknowledgeProviderTerms: true });
  await changePersonAccess(request, PERSON, { kind: "bots", id: CLAUDE, level: "none", acknowledgeProviderTerms: true });
  await changePersonAccess(request, PERSON, { kind: "mcp-servers", id: REMOTE, grant: true });
  await changePersonAccess(request, PERSON, { kind: "mcp-servers", id: REMOTE, grant: false });
  const person = `/api/admin/people/${PERSON}`;
  expect(calls).toEqual([
    { path: `${person}/access/bots/${CLAUDE}`, method: "PUT", body: { level: "manage", acknowledgeProviderTerms: true } },
    { path: `${person}/access/bots/${CLAUDE}`, method: "DELETE", body: undefined },
    { path: `${person}/access/mcp-servers/${REMOTE}`, method: "PUT", body: {} },
    { path: `${person}/access/mcp-servers/${REMOTE}`, method: "DELETE", body: undefined },
  ]);
});

test("session revokes and Team key quotas go to the person's own routes", async () => {
  const { calls, request } = recorder();
  await revokePersonSession(request, PERSON, "device", REMOTE);
  await setSharedProviderQuota(request, PERSON, "claude", { dailyRunLimit: 20, concurrentRunLimit: null });
  expect(calls).toEqual([
    { path: `/api/admin/people/${PERSON}/sessions/device/${REMOTE}`, method: "DELETE", body: undefined },
    { path: `/api/admin/people/${PERSON}/team-providers/claude/quota`, method: "PUT", body: { dailyRunLimit: 20, concurrentRunLimit: null } },
  ]);
});

test("the people list asks for Team key use", async () => {
  const { calls, request } = recorder(() => Response.json({ people: [] }));
  await expect(listPeople(request, new AbortController().signal)).resolves.toEqual([]);
  expect(calls.map(({ path }) => path)).toEqual(["/api/admin/people?teamQuotas=1"]);
});

test("leaving the host posts to the caller's own route", async () => {
  const { calls, request } = recorder();
  await leaveHost(request);
  expect(calls).toEqual([{ path: "/api/me/leave", method: "POST", body: undefined }]);
});

test("a leave whose cleanup is still pending still counts as leaving", async () => {
  const answer = (status: number, error: string) => () => Response.json({ error }, { status });
  await expect(leaveHost(recorder(answer(503, "offboarding_cleanup_pending")).request).catch(leftHost)).resolves.toBe(true);
  await expect(leaveHost(recorder(answer(503, "unavailable")).request).catch(leftHost)).resolves.toBe(false);
  await expect(leaveHost(recorder(answer(403, "forbidden")).request).catch(leftHost)).resolves.toBe(false);
});

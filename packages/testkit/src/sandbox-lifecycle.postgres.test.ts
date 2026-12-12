import { randomUUID } from "node:crypto";
import { migrate } from "drizzle-orm/postgres-js/migrator";
import { expect, onTestFinished, test } from "vitest";
import { DockerSandboxProvider } from "@ownbot/adapters";
import { EnsureRequestSchema, SANDBOX_IDLE_MS, StopRequestSchema, type EnsureRequest, type StopRequest } from "@ownbot/contracts";
import {
  beginBotComputerStop, claimBotComputer, claimIdleBotComputers, getBotComputer, listAuditEvents,
  putBotSandboxEgress, putBotWebAccess, releaseBotComputer, updateBot,
} from "@ownbot/db";
import { createScratchDatabase, migrationsFolder } from "@ownbot/db/migration-test-db";
import { createSandboxLifecycle } from "@ownbot/runner/sandbox/lifecycle.ts";
import { createSandboxScreenService, sandboxScreenForDb } from "../../../apps/server/src/services/sandbox-screen.ts";
import { asUser, createAgentHarness, seededBotId, seedActor } from "./harness.ts";

test.skipIf(process.env.VERIFY_DATABASE !== "1")("owner lifecycle serializes wake, run, heartbeat and idle claims on Postgres", async () => {
  const scratch = await createScratchDatabase();
  onTestFinished(() => scratch.drop());
  const { db } = scratch.handle;
  await migrate(db, { migrationsFolder });
  const settings = {
    key: "lifecycle-fixture-key".repeat(3), supervisorUrl: "http://127.0.0.1:4300",
    origin: "http://127.0.0.1:4301", deployment: "test",
  };
  let time = Date.now();
  const now = () => new Date(time);
  const ensures: EnsureRequest[] = [];
  const stops: StopRequest[] = [];
  let busyTerminal = false;
  let ownerControl = false;
  let pendingTakeover = false;
  let loseProvisionReply = false;
  let gate: { entered: () => void; wait: Promise<void> } | undefined;
  const provider = new DockerSandboxProvider({
    supervisorUrl: settings.supervisorUrl, supervisorToken: "t".repeat(40),
    fetch: async (url, request) => {
      const path = new URL(String(url)).pathname;
      if (path === "/health") return Response.json({ ready: true, guard: true, offline: true, proxy: true, workspace: true });
      const botId = path.split("/")[2]!;
      const body: unknown = JSON.parse(String(request?.body));
      if (path.endsWith("/ensure")) {
        const ensure = EnsureRequestSchema.parse(body);
        ensures.push(ensure);
        const audit = await listAuditEvents(db, { userId, botId });
        expect(audit).toContainEqual(expect.objectContaining({
          eventType: "sandbox.computer_started", target: { computerGeneration: String(ensure.generation) },
        }));
        gate?.entered();
        await gate?.wait;
        if (loseProvisionReply) throw new Error("Supervisor reply lost");
        return Response.json({
          providerRef: "fixture", generation: ensure.generation, fresh: true,
          endpoint: { host: "127.0.0.1", port: 4100 }, token: "a".repeat(64), specHash: "b".repeat(64),
        });
      }
      const stop = StopRequestSchema.parse(body);
      stops.push(stop);
      expect(await listAuditEvents(db, { userId, botId })).toContainEqual(expect.objectContaining({
        eventType: "sandbox.computer_stopped", target: {
          computerGeneration: String(stop.generation), stopReason: stop.activity ?? "dirty",
        },
      }));
      if (busyTerminal || pendingTakeover || (ownerControl && stop.activity === "idle")) {
        return Response.json({ error: "busy" }, { status: 409 });
      }
      ownerControl = false;
      return Response.json({ stopped: true });
    },
  });
  const lifecycle = createSandboxLifecycle({
    db, provider, deployment: settings.deployment, egressCeiling: new Set(["allowed.example.com"]), now,
    canUseAgentProfile: async () => true,
  });
  const harness = createAgentHarness({
    database: scratch.handle, sandboxScreen: () => createSandboxScreenService(sandboxScreenForDb(db), settings, lifecycle),
  });
  onTestFinished(() => harness.close());
  const { app } = harness;
  const userId = await seedActor(db);
  const stranger = await seedActor(db);
  const botId = await seededBotId(app, userId);
  const scope = { userId, botId };
  const post = (action: string, actor = userId, id = botId) => app.request(`/api/bots/${id}/sandbox/screen/${action}`, {
    method: "POST", headers: asUser(actor),
  });
  const reap = () => lifecycle.reapIdle(new AbortController().signal);

  for (const action of ["start", "wake", "stop", "heartbeat"]) {
    for (const [actor, id] of [[stranger, botId], [userId, "invalid"], [userId, randomUUID()]] as const) {
      const denied = await post(action, actor, id);
      expect(denied.status).toBe(404);
      expect(await denied.json()).toEqual({ error: "not_found" });
    }
  }
  expect(await (await post("heartbeat")).json()).toEqual({ state: "off" });
  expect(await getBotComputer(db, scope)).toBeUndefined();
  expect(ensures).toHaveLength(0);
  expect(await (await post("start")).json()).toEqual({ state: "running", generation: 1 });
  expect(await (await post("start")).json()).toEqual({ state: "running", generation: 1 });
  expect(ensures).toHaveLength(1);

  // Simulate the sweep finding an idle row just as the open panel sends its heartbeat.
  time += SANDBOX_IDLE_MS;
  const [idle] = await claimIdleBotComputers(db, {
    owner: randomUUID(), idleBefore: new Date(time - SANDBOX_IDLE_MS), now: now(), leaseMs: 60_000, limit: 1,
  });
  expect(idle?.row.botId).toBe(botId);
  const idleClaim = { ...scope, owner: idle!.owner, fence: idle!.fence, generation: idle!.row.generation };
  expect(await (await post("heartbeat")).json()).toEqual({ state: "running", generation: 1 });
  expect(await beginBotComputerStop(db, {
    ...idleClaim, reason: "idle", idleBefore: new Date(time - SANDBOX_IDLE_MS), now: now(), leaseMs: 60_000,
  })).toEqual({ status: "keep" });
  await releaseBotComputer(db, { ...idleClaim, preserveActivity: true, now: now() });
  time += SANDBOX_IDLE_MS - 1;
  expect(await reap()).toBe(0);
  const run = await claimBotComputer(db, { ...scope, owner: randomUUID(), now: now(), providerKind: "docker", leaseMs: 60_000 });
  if (typeof run === "string") throw new Error("Expected a run claim");
  time += 1;
  expect(await reap()).toBe(0);
  const busy = await post("stop");
  expect(busy.status).toBe(409);
  expect(await busy.json()).toEqual({ error: "busy" });
  expect(stops).toHaveLength(0);
  await releaseBotComputer(db, { ...scope, owner: run.owner, fence: run.fence, now: now() });
  time += SANDBOX_IDLE_MS;
  ownerControl = true;
  expect(await reap()).toBe(0);
  expect(await getBotComputer(db, scope)).toMatchObject({ state: "running", generation: 1, leaseOwner: null });
  ownerControl = false;
  pendingTakeover = true;
  expect(await reap()).toBe(0);
  expect(await getBotComputer(db, scope)).toMatchObject({ state: "running", generation: 1, leaseOwner: null });
  pendingTakeover = false;
  expect(await reap()).toBe(1);
  expect(stops).toHaveLength(3);
  expect(stops.at(-1)).toMatchObject({ generation: 1, graceful: true, activity: "idle" });
  expect(await (await post("heartbeat")).json()).toEqual({ state: "suspended" });
  expect(ensures).toHaveLength(1);

  await putBotWebAccess(db, { ...scope, webAccess: false });
  await putBotSandboxEgress(db, { ...scope, enabled: true, hosts: ["allowed.example.com"] });
  await updateBot(db, { ...scope, fields: { runtimeKind: "cli", provider: "claude" } });
  let entered!: () => void;
  let finish!: () => void;
  const booting = new Promise<void>((resolve) => { entered = resolve; });
  gate = { entered, wait: new Promise<void>((resolve) => { finish = resolve; }) };
  const wake = Promise.resolve(post("wake"));
  try {
    await Promise.race([booting, wake.then(() => { throw new Error("Wake ended before provision"); })]);
    expect((await post("wake")).status).toBe(409);
  } finally {
    finish();
  }
  expect(await (await wake).json()).toEqual({ state: "running", generation: 2 });
  expect(ensures).toHaveLength(2);
  expect(ensures[1]).toMatchObject({
    generation: 2, profile: "agent", agentProvider: "claude",
    egress: { hosts: ["allowed.example.com"], revision: 2 },
  });
  busyTerminal = true;
  expect((await post("stop")).status).toBe(409);
  expect(await getBotComputer(db, scope)).toMatchObject({ state: "running", generation: 2, leaseOwner: null });
  busyTerminal = false;
  ownerControl = true;
  expect(await (await post("stop")).json()).toEqual({ state: "off" });
  expect(ownerControl).toBe(false);
  expect(await (await post("stop")).json()).toEqual({ state: "off" });
  expect(stops).toHaveLength(5);
  expect(stops.at(-1)).toMatchObject({ generation: 2, activity: "owner", graceful: true });

  // A crashed boot may have created Docker resources before returning a ref.
  const abandoned = await claimBotComputer(db, { ...scope, owner: randomUUID(), now: now(), providerKind: "docker", leaseMs: 60_000 });
  expect(abandoned).toMatchObject({ row: { state: "booting", generation: 3, providerRef: null } });
  time += 60_000;
  expect(await reap()).toBe(1);
  expect(stops.at(-1)).toMatchObject({ generation: 3, revoke: true });
  expect(await (await post("heartbeat")).json()).toEqual({ state: "off" });
  expect(ensures).toHaveLength(2);
  gate = undefined;
  loseProvisionReply = true;
  expect((await post("start")).status).toBe(503);
  expect(await getBotComputer(db, scope)).toMatchObject({ state: "error", generation: 4, dirty: true, providerRef: null });
  expect(await reap()).toBe(1);
  expect(stops.at(-1)).toMatchObject({ generation: 4, revoke: true });
});

import { randomUUID } from "node:crypto";
import { migrate } from "drizzle-orm/postgres-js/migrator";
import { expect, onTestFinished, test } from "vitest";
import { DockerSandboxProvider } from "@ownbot/adapters";
import { EnsureRequestSchema, WorkspaceRequestSchema } from "@ownbot/contracts";
import { getBotComputer, listAuditEvents } from "@ownbot/db";
import { createScratchDatabase, migrationsFolder } from "@ownbot/db/migration-test-db";
import { createSandboxLifecycle, SandboxBusyError } from "@ownbot/runner/sandbox/lifecycle.ts";
import { createSandboxScreenService, sandboxScreenForDb } from "../../../apps/server/src/services/sandbox-screen.ts";
import { asUser, createAgentHarness, seededBotId, seedActor } from "./harness.ts";

test.skipIf(process.env.VERIFY_DATABASE !== "1")("workspace routes hide other actors and maintenance fences a rebuild and stale jobs", async () => {
  const scratch = await createScratchDatabase();
  onTestFinished(() => scratch.drop());
  const { db } = scratch.handle;
  await migrate(db, { migrationsFolder });
  const settings = { key: "screen".repeat(10), supervisorUrl: "http://127.0.0.1:4300", origin: "http://127.0.0.1:4301", deployment: "test" };
  const revision = randomUUID();
  let jobRouteCalls = 0;
  let jobRunning = false;
  let clock = new Date();
  let enter!: () => void;
  let release!: () => void;
  const entered = new Promise<void>((resolve) => { enter = resolve; });
  const wait = new Promise<void>((resolve) => { release = resolve; });
  const provider = new DockerSandboxProvider({ supervisorUrl: settings.supervisorUrl, supervisorToken: "t".repeat(40), async fetch(input, request) {
    const path = new URL(String(input)).pathname;
    if (path === "/health") return Response.json({ ready: true, guard: true, offline: true, proxy: true, workspace: true });
    if (path === "/computers") return Response.json({ computers: [] });
    if (path.endsWith("/ensure")) {
      const { generation } = EnsureRequestSchema.parse(JSON.parse(String(request?.body)));
      return Response.json({ providerRef: "fixture", generation, fresh: true,
        endpoint: { host: "127.0.0.1", port: 4100 }, token: "a".repeat(64), specHash: "b".repeat(64) });
    }
    if (path.endsWith("/stop")) {
      return jobRunning ? Response.json({ error: "busy" }, { status: 409 }) : Response.json({ stopped: true });
    }
    if (path.endsWith("/job")) {
      jobRouteCalls++;
      const { jobId } = JSON.parse(String(request?.body)) as { jobId: string };
      return Response.json({ jobId, status: "completed", exitCode: 0, stdout: "done", stderr: "", truncated: false });
    }
    const { operation, generation } = WorkspaceRequestSchema.parse(JSON.parse(String(request?.body)));
    expect(generation).toBe(1);
    if (operation.action === "revisions") return Response.json([{ id: revision, savedAt: "2026-12-10T00:00:00.000Z" }]);
    if (operation.action === "list") return Response.json({ entries: [{ path: "note.txt", size: 3, type: "file" }], truncated: false });
    if (operation.action === "preview") return new Response("old", { headers: { "content-length": "3" } });
    if (operation.action === "update") return Response.json({ error: "backup_failed" }, { status: 503 });
    expect(operation).toEqual({ action: "recover", revision });
    enter();
    await wait;
    return Response.json({ ok: true });
  } });
  const idleMs = 60_000;
  const lifecycle = createSandboxLifecycle({ db, provider, egressCeiling: new Set(), deployment: settings.deployment, now: () => clock, idleMs });
  const harness = createAgentHarness({ database: scratch.handle, sandboxScreen: () => createSandboxScreenService(sandboxScreenForDb(db), settings, lifecycle) });
  onTestFinished(() => harness.close());
  const { app } = harness;
  const userId = await seedActor(db);
  const stranger = await seedActor(db);
  const botId = await seededBotId(app, userId);
  const scope = { userId, botId };
  const operation = { action: "recover" as const, revision };
  async function request(path: string, actor = userId, id = botId, body?: object) {
    return app.request(`/api/bots/${id}/sandbox/${path}`, {
      headers: { ...asUser(actor), ...(body ? { "content-type": "application/json" } : {}) },
      ...(body ? { method: "POST", body: JSON.stringify(body) } : {}),
    });
  }
  await lifecycle.start(scope, "start");
  const failedUpdate = await request("maintenance", userId, botId, { action: "update" });
  expect(failedUpdate.status).toBe(503);
  expect(await failedUpdate.json()).toEqual({ error: "backup_failed" });
  expect(await getBotComputer(db, scope)).toMatchObject({ generation: 1, state: "running", leaseOwner: null });
  await lifecycle.stop(scope);
  for (const [actor, id] of [[stranger, botId], [userId, "invalid"], [userId, randomUUID()]]) {
    for (const path of ["workspace-revisions", "files", "files/download?preview=1&path=note.txt", "maintenance"]) {
      const response = await request(path, actor, id, path === "maintenance" ? operation : undefined);
      expect(response.status).toBe(404);
      expect(await response.json()).toEqual({ error: "not_found" });
    }
  }
  expect(await (await request("files")).json()).toMatchObject({ entries: [{ path: "note.txt" }] });
  expect(await (await request("files/download?preview=1&path=note.txt")).text()).toBe("old");
  expect(await (await request("workspace-revisions")).json()).toMatchObject([{ id: revision }]);
  const recovery = request("maintenance", userId, botId, operation);
  try {
    await Promise.race([entered, recovery.then((response) => { throw new Error(`Recovery exited before reservation check: ${response.status}`); })]);
    await expect(lifecycle.start(scope, "wake")).rejects.toBeInstanceOf(SandboxBusyError);
    expect(await getBotComputer(db, scope)).toMatchObject({ generation: 1, state: "suspending" });
  } finally { release(); }
  expect(await (await recovery).json()).toEqual({ state: "running", generation: 2 });
  expect(await getBotComputer(db, scope)).toMatchObject({ generation: 2, leaseOwner: null });
  expect(await listAuditEvents(db, scope)).toContainEqual(expect.objectContaining({ action: "sandbox.computer_recover" }));
  await expect(lifecycle.commandJob({ ...scope, runId: randomUUID(), threadId: randomUUID(), signal: new AbortController().signal, ttlMs: 5_000 },
    {} as never, "cancel", `1.${randomUUID()}`)).rejects.toMatchObject({ code: "not_found" });
  expect(jobRouteCalls).toBe(0);
  const signal = new AbortController().signal;
  const run = { ...scope, runId: randomUUID(), threadId: randomUUID(), signal, ttlMs: 5_000 };
  const jobId = `2.${randomUUID()}`;
  await expect(lifecycle.commandJob({ ...run, userId: stranger }, {} as never, "status", jobId)).rejects.toMatchObject({ code: "not_found" });
  jobRunning = true;
  clock = new Date(clock.getTime() + idleMs + 1);
  expect(await lifecycle.reapIdle(signal)).toBe(0);
  expect(await getBotComputer(db, scope)).toMatchObject({ generation: 2, state: "running", leaseOwner: null });
  jobRunning = false;
  await expect(lifecycle.commandJob(run, {} as never, "status", jobId)).resolves.toMatchObject({ jobId, status: "completed" });
  expect(await lifecycle.reapIdle(signal)).toBe(1);
  expect(await getBotComputer(db, scope)).toMatchObject({ generation: 2, state: "suspended", leaseOwner: null });
  await expect(lifecycle.commandJob(run, {} as never, "status", jobId)).rejects.toMatchObject({ code: "not_found" });
  expect(jobRouteCalls).toBe(1);
});

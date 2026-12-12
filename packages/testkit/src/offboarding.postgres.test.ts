import { spawn, type ChildProcess } from "node:child_process";
import { once } from "node:events";
import { createServer } from "node:http";
import { fileURLToPath } from "node:url";
import { and, eq, sql } from "drizzle-orm";
import { migrate } from "drizzle-orm/postgres-js/migrator";
import { afterAll, afterEach, beforeAll, beforeEach, describe, expect, test } from "vitest";
import { createMessagingSurface, createSecretStore, parseMessagingSettings } from "@ownbot/adapters";
import { MessagingIntegrationListSchema } from "@ownbot/contracts";
import {
  authorizeMessagingSend,
  claimMessagingDelivery,
  createSchedule,
  fireScheduleNow,
  getOwnedSchedule,
  offerDueSchedule,
  createThread,
  deleteUsersByIds,
  getRunForThreadUser,
  getThreadForUser,
  insertPolicyRule,
  jobOutbox,
  listScheduleFires,
  listThreadInterrupts,
  messagingDeliveries,
  messagingInbound,
  queueMessagingOutcome,
  revokeUserAccess,
} from "@ownbot/db";
import { type ScratchDatabase, createScratchDatabase, migrationsFolder } from "@ownbot/db/migration-test-db";
import { createMessagingDeliveryService } from "@ownbot/runner/services/messaging-delivery.ts";
import { createDbSecretRecords } from "@ownbot/runner/services/secrets.ts";
import { createApp } from "@ownbot/server";
import { botHookRequest } from "./bot-hook-emulator.ts";
import { asUser, runBody, seedActor, signInAs } from "./harness.ts";
import { createMessagingEmulator, slackCredential, slackRequest } from "./messaging-emulator.ts";
import { TEST_AUTH_ENV } from "./test-auth-env.ts";
import { seedBot } from "@ownbot/db/test-seed";

const root = fileURLToPath(new URL("../../../", import.meta.url));
const SECRETS_KEY = "offline-passphrase-of-more-than-32-characters";
const gate = () => { let open!: () => void; const promise = new Promise<void>((resolve) => { open = resolve; }); return { promise, open }; };

type Wire = { event: Record<string, any> };
async function* frames(response: Response): AsyncGenerator<Wire> {
  const reader = response.body!.getReader();
  const decoder = new TextDecoder();
  let pending = "";
  try {
    for (;;) {
      const next = await reader.read();
      if (next.done) break;
      pending += decoder.decode(next.value, { stream: true });
      for (let end = pending.indexOf("\n\n"); end >= 0; end = pending.indexOf("\n\n")) {
        const block = pending.slice(0, end); pending = pending.slice(end + 2);
        const data = block.split("\n").find((line) => line.startsWith("data:"));
        if (data) yield { event: JSON.parse(data.slice(5)) };
      }
    }
  } finally { await reader.cancel().catch(() => {}); }
}
async function collect(stream: AsyncGenerator<Wire>) { const result: Wire[] = []; for await (const frame of stream) result.push(frame); return result; }

describe.skipIf(process.env.VERIFY_DATABASE !== "1")("Host offboarding: a removed person's runs (API + worker process)", () => {
  let scratch: ScratchDatabase;
  let member: string;
  let admin: string;
  let botId: string;
  let threadId: string;
  let origin: string;
  let requests: unknown[];
  let release: ReturnType<typeof gate>;
  let entered: ReturnType<typeof gate>;
  /** text: "hello", waits for release, " world". tool: waits for release, then calls rename_thread. approval: calls it at once. */
  let mode: "text" | "tool" | "approval";
  let stopProvider: () => Promise<void>;
  const children: ChildProcess[] = [];

  async function stop(child: ChildProcess) {
    if (child.exitCode !== null || child.signalCode !== null) return;
    const ended = once(child, "exit");
    child.kill("SIGTERM");
    const watchdog = setTimeout(() => child.kill("SIGKILL"), 10_000);
    try { await ended; } finally { clearTimeout(watchdog); }
  }
  async function processFor(kind: "server" | "worker", providerUrl: string) {
    const child = spawn(process.execPath, ["--import", "tsx", ...(kind === "worker" ? ["packages/testkit/fixtures/scripted-worker.ts", providerUrl] : ["apps/server/src/index.ts"])], {
      cwd: root, stdio: ["ignore", "pipe", "pipe"],
      env: {
        PATH: process.env.PATH, NODE_ENV: "test", DATABASE_URL: scratch.url, TOOL_POLICY_MODE: "rules",
        ...TEST_AUTH_ENV, PORT: "0", LOG_LEVEL: "info", LOG_COLOR: "off", THREAD_TITLES: "off",
        RUN_MAX_DURATION_MS: "20000", SHUTDOWN_GRACE_MS: "2000", OWNBOT_SECRETS_KEY: SECRETS_KEY,
      },
    });
    children.push(child);
    let output = ""; let pending = "";
    const port = await new Promise<number | undefined>((resolve, reject) => {
      child.on("error", reject);
      child.on("exit", (code) => reject(new Error(`${kind} exited ${code}: ${output}`)));
      child.stderr!.on("data", (chunk) => { output += String(chunk); });
      child.stdout!.on("data", (chunk) => {
        output += String(chunk); pending += String(chunk);
        for (let end = pending.indexOf("\n"); end >= 0; end = pending.indexOf("\n")) {
          const line = pending.slice(0, end); pending = pending.slice(end + 1);
          if (!line.startsWith("{")) continue;
          const entry = JSON.parse(line);
          if (entry.event === (kind === "server" ? "server.listening" : "worker.ready")) resolve(entry.port);
        }
      });
    });
    return `http://127.0.0.1:${port}`;
  }
  let provider: string;
  const startWorker = () => processFor("worker", provider);
  const call = (user: string, url: string, init: RequestInit = {}) =>
    fetch(url, { ...init, headers: { ...asUser(user), ...(init.headers as Record<string, string> | undefined) } });
  const submit = (runId: string, resume?: unknown[]) => call(member, `${origin}/api/agents/${botId}/runs`, {
    method: "POST", headers: { "content-type": "application/json" },
    body: runBody({ threadId, runId, messages: resume ? [] : [{ id: crypto.randomUUID(), role: "user", content: "Hello" }], resume }),
  });
  const scope = (runId: string) => ({ userId: member, threadId, runId });
  async function removeMember() {
    expect((await call(admin, `${origin}/api/admin/people/${member}/revoke`, { method: "POST" })).status).toBe(204);
    // What removal already guarantees: the person's next request is refused.
    expect((await call(member, `${origin}/api/bots`)).status).toBe(401);
  }
  async function terminalRun(runId: string) {
    const committed = gate();
    const read = () => getRunForThreadUser(scratch.handle.db, scope(runId));
    async function check() {
      const row = await read();
      if (row && ["cancelled", "failed", "completed"].includes(row.status)) committed.open();
    }
    const listener = await scratch.handle.listen("ownbot_events", (id) => {
      if (id === threadId) void check();
    });
    try {
      await check();
      await committed.promise;
      return await read();
    } finally { await listener.unlisten(); }
  }
  const title = async () => (await getThreadForUser(scratch.handle.db, { userId: member, threadId }))?.title;
  const toolResults = (wire: Wire[]) => wire.filter((frame) => frame.event.type === "TOOL_CALL_RESULT");

  beforeEach(async () => {
    scratch = await createScratchDatabase(); await migrate(scratch.handle.db, { migrationsFolder });
    member = await seedActor(scratch.handle.db);
    admin = await seedActor(scratch.handle.db);
    await signInAs(scratch.handle.db, admin, "admin");
    botId = (await seedBot(scratch.handle.db, { userId: member })).id;
    threadId = (await createThread(scratch.handle.db, { userId: member, botId })).id;
    requests = []; release = gate(); entered = gate(); mode = "text";
    const server = createServer(async (req, res) => {
      if (req.method === "GET") {
        await release.promise;
        res.end();
        return;
      }
      let body = "";
      for await (const chunk of req) body += String(chunk);
      requests.push(JSON.parse(body));
      entered.open();
      const first = requests.length === 1;
      const reply = { kind: "stream", chunks: ["hello", " world"] };
      const response = mode === "text" ? reply : first
        ? { kind: "tool-calls", calls: [{ id: "rename-call", name: "rename_thread", arguments: '{"title":"Renamed after removal"}' }] }
        : { kind: "stream", chunks: ["done"] };
      const pause = mode === "text" ? "afterText" : mode === "tool" && first ? "before" : undefined;
      res.end(JSON.stringify({ response, pause }));
    });
    server.listen(0, "127.0.0.1"); await once(server, "listening");
    const address = server.address(); if (!address || typeof address === "string") throw new Error("Provider did not listen");
    provider = `http://127.0.0.1:${address.port}`;
    stopProvider = async () => { server.closeAllConnections(); await new Promise<void>((resolve) => server.close(() => resolve())); };
    origin = await processFor("server", provider);
  });
  afterEach(async () => {
    release?.open();
    await Promise.all(children.splice(0).map(stop));
    await stopProvider?.(); await scratch?.drop();
  });

  test("removal closes the stream and prevents a queued run from reaching a provider", async () => {
    release.open();
    const runId = crypto.randomUUID();
    const response = await submit(runId); expect(response.status).toBe(200);
    expect(await getRunForThreadUser(scratch.handle.db, scope(runId))).toMatchObject({ status: "queued" });
    const stream = frames(response);
    // Admission logged RUN_STARTED before the removal; read it first so the removal comes after it.
    expect((await stream.next()).value).toMatchObject({ event: { type: "RUN_STARTED", runId } });
    await removeMember();
    // No worker exists yet: the stream closes on removal alone and sends nothing more.
    expect(await collect(stream)).toEqual([]);
    await startWorker();
    expect(await terminalRun(runId)).toMatchObject({ status: "cancelled" });
    expect(requests).toHaveLength(0);
  });

  test("a model paused before proposing a tool cannot use an old allow rule after removal", async () => {
    mode = "tool";
    // The person allowed this tool for the bot before they were removed.
    await insertPolicyRule(scratch.handle.db, { userId: member, botId, effect: "allow", match: { tools: ["rename_thread"] } });
    await startWorker();
    const runId = crypto.randomUUID();
    const response = await submit(runId); expect(response.status).toBe(200);
    // Barrier: the provider holds its answer (the tool call) until the person is removed.
    await entered.promise;
    await removeMember();
    release.open();
    const streamed = await collect(frames(response));
    expect(toolResults(streamed)).toHaveLength(0);
    expect(await terminalRun(runId)).toMatchObject({ status: "cancelled" });
    expect(await title()).not.toBe("Renamed after removal");
    expect(requests).toHaveLength(1);
  });

  test("removal closes a live SSE stream before the paused model emits its next text", async () => {
    await startWorker();
    const runId = crypto.randomUUID();
    const stream = frames(await submit(runId));
    // Read up to the first text without closing the stream (a for-await break would cancel it).
    for (let next = await stream.next(); !next.done && next.value.event.type !== "TEXT_MESSAGE_CONTENT"; next = await stream.next());
    const before = (await getRunForThreadUser(scratch.handle.db, scope(runId)))!;
    expect(before.status).toBe("running");
    await removeMember();
    await collect(stream);
    release.open();
    expect(await terminalRun(runId)).toMatchObject({ status: "cancelled" });
  });

  test("removal cancels a pending approval and a new sign-in cannot reuse it", async () => {
    mode = "approval"; release.open();
    await insertPolicyRule(scratch.handle.db, { userId: member, botId, effect: "ask", match: { tools: ["rename_thread"] } });
    await startWorker();
    const first = await collect(frames(await submit(crypto.randomUUID())));
    const interrupt = first.at(-1)!.event.outcome.interrupts[0].id as string;
    await removeMember();
    const answer = [{ interruptId: interrupt, status: "resolved", payload: { approved: true } }];
    expect((await submit(crypto.randomUUID(), answer)).status).toBe(401);
    expect(await listThreadInterrupts(scratch.handle.db, { userId: member, threadId, open: true })).toEqual([]);
    expect(await listThreadInterrupts(scratch.handle.db, { userId: member, threadId })).toEqual(
      expect.arrayContaining([expect.objectContaining({ id: interrupt, status: "cancelled" })]),
    );
    expect(await title()).not.toBe("Renamed after removal");
    expect(requests).toHaveLength(1);

    // Restore lets the person sign in again; it does not bring back a session, nor answer for them.
    expect((await call(admin, `${origin}/api/admin/people/${member}/restore`, { method: "POST" })).status).toBe(204);
    expect((await submit(crypto.randomUUID(), answer)).status).toBe(401);
    expect(await title()).not.toBe("Renamed after removal");
    await signInAs(scratch.handle.db, member);
    const stale = await submit(crypto.randomUUID(), answer);
    expect(stale.status).toBe(409);
    expect(await stale.json()).toEqual({ error: "interrupt_resolved" });
    expect(requests).toHaveLength(1);
  });

  test("a due routine cannot wake after removal or catch up on restore", async () => {
    const due = new Date();
    const cron = `${(due.getUTCMinutes() + 30) % 60} * * * *`;
    const routine = await createSchedule(scratch.handle.db, { userId: member, botId, threadId, cron, timezone: "UTC", prompt: "Routine after removal", nextRunAt: due });
    if (typeof routine === "string") throw new Error(routine);
    await removeMember();
    const db = scratch.handle.db;
    const wake = () => offerDueSchedule(db, { userId: member, routineId: routine.id, scheduledFor: due,
      now: due, durable: true, minIntervalMs: 0, next: () => null });
    expect(await wake()).toBeUndefined();
    expect(await fireScheduleNow(db, { userId: member, id: routine.id })).toBe("not_found");
    expect(await getOwnedSchedule(db, member, routine.id)).toMatchObject({ enabled: false, pauseReason: "access_revoked" });
    expect((await call(admin, `${origin}/api/admin/people/${member}/restore`, { method: "POST" })).status).toBe(204);
    expect(await wake()).toBeUndefined();
    expect(await listScheduleFires(db, member, routine.id, 0, 10)).toEqual([]);
    expect(requests).toHaveLength(0);
  });

  test("a running routine cannot continue after its creator is removed", async () => {
    const db = scratch.handle.db;
    const routine = await createSchedule(db, { userId: member, botId, threadId, cron: "0 * * * *", timezone: "UTC", prompt: "Running routine", nextRunAt: null });
    if (typeof routine === "string") throw new Error(routine);
    const started = await fireScheduleNow(db, { userId: member, id: routine.id });
    if (typeof started === "string" || !("runId" in started)) throw new Error("Expected a queued routine run");
    await startWorker();
    await entered.promise;
    await removeMember();
    release.open();
    expect(await terminalRun(started.runId)).toMatchObject({ status: "cancelled" });
    expect(requests).toHaveLength(1);
  });

  test("cleanup failure leaves the deny committed and blocks restore until cleanup succeeds", async () => {
    const db = scratch.handle.db;
    const routine = await createSchedule(db, { userId: member, botId, threadId, cron: "0 * * * *", timezone: "UTC", prompt: "Pending routine", nextRunAt: new Date() });
    if (typeof routine === "string") throw new Error(routine);
    await db.execute(sql`alter table schedules add constraint offboarding_test_failure check (enabled) not valid`);
    const manage = (action: "revoke" | "restore") => call(admin, `${origin}/api/admin/people/${member}/${action}`, { method: "POST" });
    try {
      const response = await manage("revoke");
      expect(response.status).toBe(503);
      expect(await response.json()).toEqual({ error: "offboarding_cleanup_pending" });
      expect((await call(member, `${origin}/api/me`)).status).toBe(401);
      expect(await getOwnedSchedule(db, member, routine.id)).toMatchObject({ enabled: true });
      expect(await offerDueSchedule(db, { userId: member, routineId: routine.id, durable: true, minIntervalMs: 0, next: () => null })).toBeUndefined();
      expect((await manage("restore")).status).toBe(503);
    } finally {
      await db.execute(sql`alter table schedules drop constraint offboarding_test_failure`);
    }
    expect((await manage("revoke")).status).toBe(204);
    expect((await manage("restore")).status).toBe(204);
    expect(await getOwnedSchedule(db, member, routine.id)).toMatchObject({ enabled: false });
  });

  test("a signed webhook for a removed member cannot admit a run", async () => {
    release.open();
    const configured = await call(member, `${origin}/api/bots/${botId}/integrations/webhook/setup`, { method: "POST" }); expect(configured.status).toBe(201);
    const { secret } = await configured.json() as { secret: string };
    const created = await call(member, `${origin}/api/routines`, { method: "POST", headers: { "content-type": "application/json" }, body: JSON.stringify({ botId, prompt: "Webhook routine", crons: [], timezone: "UTC", webhookEnabled: true }) });
    expect(created.status).toBe(201);
    await removeMember();
    // Signed ingress carries no session: the webhook secret is the only authority it checks.
    const result = await fetch(`${origin}/api/bots/${botId}/webhook`, botHookRequest({ provider: "webhook", secret, body: "After removal", timestamp: String(Math.floor(Date.now() / 1000)) }));
    expect(result.status).toBe(401);
    expect(requests).toHaveLength(0);
  });
});

describe.skipIf(process.env.VERIFY_DATABASE !== "1")("Host offboarding: a removed person's messaging (in process, messaging emulator)", () => {
  let scratch: ScratchDatabase;
  let emulator: Awaited<ReturnType<typeof createMessagingEmulator>>;
  let member: string;
  let admin: string;
  beforeAll(async () => { scratch = await createScratchDatabase(); await migrate(scratch.handle.db, { migrationsFolder }); emulator = await createMessagingEmulator(); });
  afterAll(async () => { await emulator?.close(); await scratch?.drop(); });
  beforeEach(async () => { member = await seedActor(scratch.handle.db); admin = await seedActor(scratch.handle.db); emulator.setMode("ok"); });
  afterEach(async () => { await deleteUsersByIds(scratch.handle.db, [member, admin]); });
  const db = () => scratch.handle.db;

  async function setup() {
    const bot = await seedBot(db(), { userId: member });
    const secrets = createSecretStore({ records: createDbSecretRecords(db()), encryptionKey: "a-test-only-passphrase-of-32-characters" });
    const surface = createMessagingSurface(parseMessagingSettings(emulator.settings));
    const app = createApp({ db: db(), secrets, messagingSurface: surface });
    const headers = { ...asUser(member), "content-type": "application/json" };
    const base = `/api/bots/${bot.id}/messaging`;
    const configured = await app.request(`${base}/integrations/slack/setup`, { method: "POST", headers, body: JSON.stringify(slackCredential) });
    expect(configured.status).toBe(200);
    const integration = MessagingIntegrationListSchema.parse(await configured.json()).integrations.find((row) => row.provider === "slack")!;
    const binding = { provider: "slack", workspaceId: "T1", channelId: "C1", senderId: "U1", replyEnabled: true };
    expect((await app.request(`${base}/bindings`, { method: "POST", headers, body: JSON.stringify(binding) })).status).toBe(201);
    const send = (ts: string) => app.request(`/api/messaging/slack/${integration.id}`, slackRequest({ ts }), { incoming: { socket: { remoteAddress: `2001:db8::${member.slice(0, 4)}` } } });
    const inbound = () => db().select().from(messagingInbound).where(eq(messagingInbound.userId, member));
    const queue = async (row: { id: string; threadId: string; runId: string }) => {
      await queueMessagingOutcome(db(), { scope: { userId: member, threadId: row.threadId, runId: row.runId }, inboundId: row.id, outcome: "completed", text: "Offline answer" });
      const [delivery] = await db().select().from(messagingDeliveries).where(and(eq(messagingDeliveries.userId, member), eq(messagingDeliveries.inboundId, row.id)));
      const [job] = await db().select().from(jobOutbox).where(and(eq(jobOutbox.userId, member), eq(jobOutbox.key, `${member}:messaging.deliver:${delivery!.id}`)));
      return { delivery: delivery!, receipt: { userId: member, key: job!.key, revision: job!.revision } };
    };
    const deliveries = createMessagingDeliveryService({ db: db(), secrets, surface });
    return { app, headers, base, send, inbound, queue, deliveries };
  }
  const remove = async () => expect(await revokeUserAccess(db(), { userId: member, revokedBy: admin })).toBe(true);

  test("removal blocks a claimed send and cancels a pending delivery", async () => {
    const at = await setup();
    expect((await at.send("200.1")).status).toBe(200);
    expect((await at.send("200.2")).status).toBe(200);
    const [first, second] = (await at.inbound()).sort((a, b) => a.createdAt.getTime() - b.createdAt.getTime());
    const claimed = await at.queue(first!);
    const claim = await claimMessagingDelivery(db(), { userId: member, deliveryId: claimed.delivery.id, receipt: claimed.receipt });
    if (!claim) throw new Error("Expected a delivery claim");
    const queued = await at.queue(second!);
    await remove();
    expect(await authorizeMessagingSend(db(), { userId: member, deliveryId: claimed.delivery.id, token: claim.token })).toBe(false);
    const before = emulator.requests.length;
    await at.deliveries.deliver({ userId: member, deliveryId: queued.delivery.id }, queued.receipt);
    const [sent] = await db().select().from(messagingDeliveries).where(eq(messagingDeliveries.id, queued.delivery.id));
    expect(sent!.status).toBe("cancelled");
    expect(emulator.requests.length).toBe(before);
  });

  test("messaging ingress for a removed member admits no work", async () => {
    const at = await setup();
    await remove();
    expect((await at.app.request(at.base + "/bindings", { headers: at.headers })).status).toBe(401);
    expect((await at.send("300.1")).status).toBe(401);
    expect(await at.inbound()).toHaveLength(0);
  });
});

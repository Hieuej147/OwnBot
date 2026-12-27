import { fork, spawn, type ChildProcess } from "node:child_process";
import { once } from "node:events";
import { createServer } from "node:http";
import { fileURLToPath } from "node:url";
import { and, eq } from "drizzle-orm";
import { migrate } from "drizzle-orm/postgres-js/migrator";
import { afterEach, beforeEach, describe, expect, test } from "vitest";
import { createSchedule, createThread, getAccessibleBot, getRunForThreadUser, getThreadForUser, insertPolicyRule, listScheduleFires, loadEventTailSnapshot, loadMessages, loadThreadEvents, messagingInbound, nudgeInteractiveRun, offerDueSchedule, runs } from "@ownbot/db";
import { admitRun } from "@ownbot/runner/executor/admit-run.ts";
import { createEventTail } from "@ownbot/runner/services/event-tail.ts";
import { nextRoutineRun } from "@ownbot/runner/services/schedule-timing.ts";
import { type ScratchDatabase, createScratchDatabase, migrationsFolder } from "@ownbot/db/migration-test-db";
import { asUser, runBody, seedActor } from "./harness.ts";
import { TEST_AUTH_ENV } from "./test-auth-env.ts";
import { createMessagingEmulator, slackCredential, slackRequest } from "./messaging-emulator.ts";
import { botHookRequest } from "./bot-hook-emulator.ts";
import { seedBot } from "@ownbot/db/test-seed";

const root = fileURLToPath(new URL("../../../", import.meta.url));
const gate = () => { let open!: () => void; const promise = new Promise<void>((resolve) => { open = resolve; }); return { promise, open }; };

type Wire = { seq?: number; event: Record<string, any> };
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
        const id = block.split("\n").find((line) => line.startsWith("id:"));
        if (data) yield { seq: id ? Number(id.slice(3)) : undefined, event: JSON.parse(data.slice(5)) };
      }
    }
  } finally { await reader.cancel().catch(() => {}); }
}
async function collect(response: Response) { const result: Wire[] = []; for await (const frame of frames(response)) result.push(frame); return result; }

describe.skipIf(process.env.VERIFY_DATABASE !== "1")("production API and two worker processes", () => {
  let scratch: ScratchDatabase;
  let userId: string;
  let botId: string;
  let threadId: string;
  let origin: string;
  let providerUrl: string;
  let requests: unknown[];
  let release: ReturnType<typeof gate>;
  let entered: ReturnType<typeof gate>;
  let providerCount: number;
  let providersEntered: ReturnType<typeof gate>;
  let mode: "text" | "reasoning" | "approval" | "catalog";
  let stopProvider: () => Promise<void>;
  const children: ChildProcess[] = [];
  let api: ChildProcess;
  let messagingEmulator: Awaited<ReturnType<typeof createMessagingEmulator>> | undefined;

  const scope = (runId: string) => ({ userId, threadId, runId });
  async function stop(child: ChildProcess) {
    if (child.exitCode !== null || child.signalCode !== null) return;
    const ended = once(child, "exit");
    child.kill("SIGTERM");
    const watchdog = setTimeout(() => child.kill("SIGKILL"), 10_000);
    try { await ended; } finally { clearTimeout(watchdog); }
  }
  async function processFor(kind: "server" | "worker", extra: Record<string, string> = {}) {
    const child = spawn(process.execPath, ["--import", "tsx", ...(kind === "worker" ? ["packages/testkit/fixtures/scripted-worker.ts", providerUrl] : ["apps/server/src/index.ts"])], {
      cwd: root, stdio: ["ignore", "pipe", "pipe"],
      env: {
        PATH: process.env.PATH, NODE_ENV: "test", DATABASE_URL: scratch.url, TOOL_POLICY_MODE: "rules",
        ...TEST_AUTH_ENV, PORT: "0", LOG_LEVEL: "info", LOG_COLOR: "off", THREAD_TITLES: "off",
        RUN_MAX_DURATION_MS: "20000", SHUTDOWN_GRACE_MS: "2000",
        ...extra,
      },
    });
    children.push(child);
    let output = ""; let pending = "";
    const ready = new Promise<number | undefined>((resolve, reject) => {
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
    const port = await ready;
    return { child, origin: `http://127.0.0.1:${port}` };
  }
  const startWorkers = () => Promise.all([processFor("worker"), processFor("worker")]);
  // The signed-in browser: its session cookie and origin on every API call (not on signed ingress).
  const call = (url: string, init: RequestInit = {}, actor = userId) => fetch(url, { ...init, headers: { ...asUser(actor), ...(init.headers as Record<string, string> | undefined) } });
  const submit = (runId: string, resume?: unknown[], target = { userId, botId, threadId }) => call(`${origin}/api/agents/${target.botId}/runs`, {
    method: "POST", headers: { "content-type": "application/json" },
    body: runBody({ threadId: target.threadId, runId, messages: resume ? [] : [{ id: crypto.randomUUID(), role: "user", content: "Hello" }], resume }),
  }, target.userId);

  beforeEach(async () => {
    scratch = await createScratchDatabase(); await migrate(scratch.handle.db, { migrationsFolder });
    userId = await seedActor(scratch.handle.db);
    const bot = await seedBot(scratch.handle.db, { userId }); botId = bot.id;
    threadId = (await createThread(scratch.handle.db, { userId, botId })).id;
    requests = []; release = gate(); entered = gate(); mode = "text";
    providerCount = 1; providersEntered = gate();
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
      if (requests.length === providerCount) providersEntered.open();
      const first = requests.length === 1;
      const reply = { kind: "stream", chunks: ["hello", " world"] };
      const tool = mode === "approval"
        ? { id: "rename-call", name: "rename_thread", arguments: '{"title":"Approved title"}' }
        : { id: "search-call", name: "tool_search", arguments: '{"query":"schedule_create"}' };
      const response = first && (mode === "approval" || mode === "catalog")
        ? { kind: "tool-calls", calls: [tool] }
        : mode === "reasoning" ? { ...reply, reasoning: "planning" } : reply;
      res.end(JSON.stringify({ response, ...(response.kind === "stream" ? { pause: "afterText" } : {}) }));
    });
    server.listen(0, "127.0.0.1"); await once(server, "listening");
    const address = server.address(); if (!address || typeof address === "string") throw new Error("Provider did not listen");
    providerUrl = `http://127.0.0.1:${address.port}`;
    stopProvider = async () => { server.closeAllConnections(); await new Promise<void>((resolve) => server.close(() => resolve())); };
    const started = await processFor("server"); api = started.child; origin = started.origin;
  });
  afterEach(async () => {
    release?.open();
    await Promise.all(children.splice(0).map(stop));
    await stopProvider?.(); await messagingEmulator?.close(); messagingEmulator = undefined; await scratch?.drop();
  });

  test("the tenth legacy Graphile turn waits while all nine slots hold provider streams", async () => {
    const db = scratch.handle.db;
    const bot = (await getAccessibleBot(db, { userId, botId }))!;
    const turns = await Promise.all(Array.from({ length: 10 }, async () => {
      const thread = await createThread(db, { userId, botId });
      const runId = crypto.randomUUID();
      await admitRun(db, { actorId: userId, bot, thread, runId, userMessages: [{ id: crypto.randomUUID(), text: "Hello" }] });
      return { userId, threadId: thread.id, runId };
    }));
    providerCount = 9;
    await processFor("worker", { ROUTINE_MAX_CONCURRENT: "9" });
    await providersEntered.promise;
    const runs = await Promise.all(turns.map((turn) => getRunForThreadUser(db, turn)));
    expect(runs.filter((run) => run?.status === "running")).toHaveLength(9);
    expect(runs.filter((run) => run?.status === "queued")).toHaveLength(1);
    providersEntered = gate(); providerCount = 10;
    release.open();
    await providersEntered.promise;
  });

  test("50 chat turns reach the fake provider before any streams are released", async () => {
    providerCount = 50;
    const db = scratch.handle.db;
    const members = await Promise.all(Array.from({ length: 10 }, async () => {
      const actor = await seedActor(db);
      const bot = await seedBot(db, { userId: actor });
      return { userId: actor, botId: bot.id };
    }));
    const turns = (await Promise.all(members.map(async (member) =>
      Promise.all(Array.from({ length: 5 }, async () => {
        const thread = await createThread(db, member);
        return { ...member, threadId: thread.id, runId: crypto.randomUUID() };
      }))))).flat();
    await processFor("worker", { ROUTINE_MAX_CONCURRENT: "9" });
    const responses = await Promise.all(turns.map((turn) => submit(turn.runId, undefined, turn)));
    const streams = responses.map(collect);
    try {
      expect(responses.every((response) => response.status === 200)).toBe(true);
      await providersEntered.promise;
      const stored = await Promise.all(turns.map((turn) => getRunForThreadUser(db, turn)));
      expect(stored.every((run) => run?.status === "running" && run.directDispatch)).toBe(true);
    } finally { release.open(); }
    for (const streamed of await Promise.all(streams)) {
      expect(streamed).toEqual(expect.arrayContaining([expect.objectContaining({ event: expect.objectContaining({ type: "RUN_FINISHED" }) })]));
    }
  }, 45_000);

  test("duplicate nudges across two workers start one provider and write one terminal", async () => {
    await startWorkers();
    const turn = scope(crypto.randomUUID());
    const stream = await submit(turn.runId);
    const nudge = () => nudgeInteractiveRun(scratch.handle.db, turn);
    await Promise.all([nudge(), nudge(), nudge()]);
    await entered.promise;
    await Promise.all([nudge(), nudge()]);
    release.open();
    expect((await collect(stream)).at(-1)?.event.type).toBe("RUN_FINISHED");
    const events = await loadThreadEvents(scratch.handle.db, turn);
    expect(events.filter((event) => event.type === "RUN_STARTED")).toHaveLength(1);
    expect(events.filter((event) => event.type === "RUN_FINISHED" || event.type === "RUN_ERROR").map(({ type }) => type)).toEqual(["RUN_FINISHED"]);
    expect(requests).toHaveLength(1);
    expect(await getRunForThreadUser(scratch.handle.db, turn)).toMatchObject({ leaseFence: 1 });
  });

  test("a queued stop settles while two workers share a full interactive allowance", async () => {
    const settings = { RUN_MAX_INTERACTIVE: "1" };
    await Promise.all([processFor("worker", settings), processFor("worker", settings)]);
    const running = await submit(crypto.randomUUID());
    await entered.promise;
    const blocked = { userId, botId, threadId: (await createThread(scratch.handle.db, { userId, botId })).id };
    const runId = crypto.randomUUID();
    const queued = await submit(runId, undefined, blocked);
    expect(await getRunForThreadUser(scratch.handle.db, { ...blocked, runId })).toMatchObject({ status: "queued" });
    try {
      expect((await call(`${origin}/api/threads/${blocked.threadId}/runs/${runId}/stop`, { method: "POST" })).status).toBe(202);
      expect((await collect(queued)).at(-1)?.event).toMatchObject({ type: "RUN_ERROR", code: "cancelled" });
      expect(requests).toHaveLength(1);
    } finally { release.open(); }
    expect((await collect(running)).at(-1)?.event.type).toBe("RUN_FINISHED");
  });

  async function killAndExpire(child: ChildProcess, runId: string) {
    const exited = once(child, "exit");
    child.kill("SIGKILL");
    expect(await exited).toEqual([null, "SIGKILL"]);
    await scratch.handle.db.update(runs).set({ leaseUntil: new Date(0) })
      .where(and(eq(runs.threadId, threadId), eq(runs.id, runId)));
  }

  test("a killed claimant is replaced after lease expiry without duplicating admitted history", async () => {
    const turn = scope(crypto.randomUUID());
    const stream = await submit(turn.runId);
    const child = fork(fileURLToPath(new URL("../fixtures/interactive-claim-worker.ts", import.meta.url)), [JSON.stringify(turn)], {
      cwd: root, execArgv: ["--import", "tsx"], env: { PATH: process.env.PATH, DATABASE_URL: scratch.url },
      stdio: ["ignore", "ignore", "inherit", "ipc"],
    });
    children.push(child);
    expect(await Promise.race([
      once(child, "message").then(([lease]) => lease),
      once(child, "exit").then(() => { throw new Error("Claim worker exited before its barrier"); }),
    ])).toMatchObject({ ...turn, fence: 1 });
    await killAndExpire(child, turn.runId);
    release.open();
    await processFor("worker");
    expect((await collect(stream)).at(-1)?.event.type).toBe("RUN_FINISHED");
    expect(await getRunForThreadUser(scratch.handle.db, turn)).toMatchObject({ status: "completed", leaseFence: 2 });
    const events = await loadThreadEvents(scratch.handle.db, turn);
    expect(events.filter(({ type }) => type === "RUN_STARTED" || type === "RUN_FINISHED" || type === "RUN_ERROR").map(({ type }) => type))
      .toEqual(["RUN_STARTED", "RUN_FINISHED"]);
    expect(requests).toHaveLength(1);
  });

  test("a killed worker that performed an effect is settled once without replay", async () => {
    mode = "approval";
    providerCount = 2;
    await insertPolicyRule(scratch.handle.db, { userId, botId, effect: "allow", match: { tools: ["rename_thread"] } });
    const { child } = await processFor("worker");
    const turn = scope(crypto.randomUUID());
    const stream = await submit(turn.runId);
    await providersEntered.promise;
    await killAndExpire(child, turn.runId);
    await startWorkers();
    expect((await collect(stream)).at(-1)?.event).toMatchObject({ type: "RUN_ERROR", code: "interrupted" });
    const events = await loadThreadEvents(scratch.handle.db, turn);
    expect(events.filter(({ type }) => type === "RUN_FINISHED" || type === "RUN_ERROR").map(({ type }) => type)).toEqual(["RUN_ERROR"]);
    expect(events.filter(({ type }) => type === "TOOL_CALL_RESULT")).toHaveLength(1);
    expect(await getThreadForUser(scratch.handle.db, turn)).toMatchObject({ title: "Approved title" });
    expect(requests).toHaveLength(2);
  });

  test("admission survives without a worker and two workers execute it only once", async () => {
    mode = "catalog";
    const policy = await call(`${origin}/api/bots/${botId}/policy-rules`, {
      method: "POST", headers: { "content-type": "application/json" }, body: JSON.stringify({ tool: "schedule_create" }),
    });
    expect(policy.status).toBe(201);
    expect(await policy.json()).toMatchObject({ rule: { match: { tools: ["schedule_create"] } } });

    const runId = crypto.randomUUID();
    const response = await submit(runId); expect(response.status).toBe(200);
    expect(await getRunForThreadUser(scratch.handle.db, scope(runId))).toMatchObject({ status: "queued" });
    expect(await loadMessages(scratch.handle.db, scope(runId))).toHaveLength(1);
    expect(await loadEventTailSnapshot(scratch.handle.db, scope(runId))).toMatchObject({
      active: { id: runId }, rows: [], events: [],
    });
    const cursorSnapshot = await loadEventTailSnapshot(scratch.handle.db, { userId, threadId, after: 0 });
    expect(cursorSnapshot.rows).toHaveLength(0);
    expect(cursorSnapshot.events).toEqual(expect.arrayContaining([expect.objectContaining({ runId, type: "RUN_STARTED" })]));
    release.open(); await startWorkers();
    const streamed = await collect(response);
    expect(streamed.at(-1)?.event.type).toBe("RUN_FINISHED");
    expect(streamed.every((frame) => frame.seq !== undefined)).toBe(true);
    expect(requests).toHaveLength(2);
    const request = requests[0] as { tools: { function: { name: string } }[] };
    const toolNames = request.tools.map((tool) => tool.function.name);
    expect(toolNames).toEqual(expect.arrayContaining(["tool_search", "tool_describe", "tool_call"]));
    expect(toolNames).not.toContain("schedule_create");
    const catalogResult = streamed.find((frame) => frame.event.type === "TOOL_CALL_RESULT");
    expect(JSON.parse(catalogResult!.event.content)).toMatchObject({
      tools: expect.arrayContaining([expect.objectContaining({ id: "schedule_create", inputSchema: expect.any(Object) })]),
      guidance: expect.arrayContaining([expect.stringContaining("Schedules belong")]),
    });
    expect(await getRunForThreadUser(scratch.handle.db, scope(runId))).toMatchObject({ status: "completed", leaseFence: 1 });
  });
  test("the drain command waits for running work and holds new work until it ends", async () => {
    const owner = crypto.randomUUID();
    const drain = async (...args: string[]) => {
      const child = spawn(process.execPath, ["--experimental-transform-types", "apps/server/src/scripts/host-drain.ts", ...args], {
        cwd: root, stdio: ["ignore", "pipe", "pipe"], env: { PATH: process.env.PATH, NODE_ENV: "production", DATABASE_URL: scratch.url },
      });
      children.push(child);
      let output = "";
      child.stdout.on("data", (chunk) => { output += String(chunk); });
      const [code] = await once(child, "close");
      return { code, output };
    };
    const begin = (wait: string) => drain("begin", "--owner", owner, "--reason", "update", "--wait", wait);
    await startWorkers();
    const first = crypto.randomUUID();
    const running = await submit(first);
    await entered.promise;
    expect(await begin("0")).toEqual({ code: 3, output: "Running runs: 1\n" });
    expect(await drain("begin", "--reason", "backup", "--wait", "0")).toMatchObject({ code: 5 });

    const held = (await createThread(scratch.handle.db, { userId, botId })).id;
    const second = crypto.randomUUID();
    const waiting = await call(`${origin}/api/agents/${botId}/runs`, {
      method: "POST", headers: { "content-type": "application/json" },
      body: runBody({ threadId: held, runId: second, messages: [{ id: crypto.randomUUID(), role: "user", content: "Hello" }] }),
    });
    release.open();
    expect((await collect(running)).at(-1)?.event.type).toBe("RUN_FINISHED");
    expect(await begin("30")).toMatchObject({ code: 0, output: expect.stringMatching(/Running runs: 0\n$/) });
    expect(JSON.parse((await drain("status")).output)).toMatchObject({ running: 0, drain: { reason: "update" } });
    expect(await getRunForThreadUser(scratch.handle.db, { userId, threadId: held, runId: second })).toMatchObject({ status: "queued" });
    expect(requests).toHaveLength(1);

    expect(await drain("end", "--owner", owner)).toMatchObject({ code: 0 });
    expect((await collect(waiting)).at(-1)?.event.type).toBe("RUN_FINISHED");
    expect(JSON.parse((await drain("status")).output)).toEqual({ running: 0, drain: null });
  });
  test.each(["slack", "teams"] as const)("%s verified routines cross API and two workers into one provider reply", async (provider) => {
    await stop(api);
    messagingEmulator = await createMessagingEmulator(); const emulator = messagingEmulator;
    const settings = { ...emulator.settings, OWNBOT_SECRETS_KEY: "offline-passphrase-of-more-than-32-characters", OWNBOT_PUBLIC_URL: "http://localhost:5173/" };
    const started = await processFor("server", settings); api = started.child; origin = started.origin;
    const json = { "content-type": "application/json" };
    const base = `${origin}/api/bots/${botId}/messaging`;
    const response = await call(`${base}/integrations/${provider}/setup`, { method: "POST", headers: json, body: JSON.stringify(provider === "slack" ? slackCredential : emulator.credential) }); expect(response.status).toBe(200);
    const metadata = await response.json() as { integrations: { id: string; provider: string }[] };
    const integrationId = metadata.integrations.find((row) => row.provider === provider)!.id;
    expect((await call(`${base}/bindings`, { method: "POST", headers: json, body: JSON.stringify({ provider, workspaceId: provider === "slack" ? "T1" : emulator.tenantId, channelId: provider === "slack" ? "C1" : "conversation-1", senderId: provider === "slack" ? "U1" : emulator.senderId, replyEnabled: true }) })).status).toBe(201);
    for (const prompt of ["First message routine", "Second message routine"]) expect((await call(`${origin}/api/routines`, { method: "POST", headers: json, body: JSON.stringify({ botId, prompt, crons: [], timezone: "UTC", messageProvider: provider }) })).status).toBe(201);
    const signed = provider === "slack" ? slackRequest({}) : await emulator.teamsRequest();
    expect((await fetch(`${origin}/api/messaging/${provider}/${integrationId}`, signed)).status).toBe(200);
    const [source] = await scratch.handle.db.select().from(messagingInbound).where(eq(messagingInbound.userId, userId)); expect(source!.routineIds).toHaveLength(2);
    release.open(); await Promise.all([processFor("worker", settings), processFor("worker", settings)]);
    const tail = await createEventTail({ db: scratch.handle.db, userId, threadId: source!.threadId, runId: source!.runId });
    const events = []; for await (const event of tail) events.push(event);
    expect(events.at(-1)?.type).toBe("RUN_FINISHED"); await emulator.waitForReply();
    expect(requests).toHaveLength(1);
    expect(emulator.requests.filter((row) => row.path === "/slack" || row.path.includes("/activities/"))).toHaveLength(1);
    const notifications = await (await call(`${origin}/api/bots/${botId}/notifications`)).json() as { notifications: { runId: string }[] };
    expect(notifications.notifications.map((row) => row.runId)).toEqual([source!.runId]);
    for (const id of source!.routineIds) expect((await listScheduleFires(scratch.handle.db, userId, id, 0, 10))![0]).toMatchObject({ runId: source!.runId, threadId: source!.threadId, runStatus: "completed" });
    const health = await (await call(`${origin}/api/worker-status`)).json() as { ready: boolean; workers: number }; expect(health).toMatchObject({ ready: true, workers: 2 });
  });
  test("signed bot webhook crosses API and two workers as one run with two history links", async () => {
    await stop(api); const settings = { OWNBOT_SECRETS_KEY: "offline-passphrase-of-more-than-32-characters" };
    const started = await processFor("server", settings); api = started.child; origin = started.origin;
    const configured = await call(`${origin}/api/bots/${botId}/integrations/webhook/setup`, { method: "POST" }); expect(configured.status).toBe(201);
    const { secret } = await configured.json() as { secret: string };
    const ids = [];
    for (const prompt of ["First webhook routine", "Second webhook routine"]) {
      const created = await call(`${origin}/api/routines`, { method: "POST", headers: { "content-type": "application/json" }, body: JSON.stringify({ botId, prompt, crons: [], timezone: "UTC", webhookEnabled: true, modelId: "ignored-routine-model", thinkingLevel: "high" }) }); expect(created.status).toBe(201);
      ids.push((await created.json() as { schedule: { id: string } }).schedule.id);
    }
    const result = await call(`${origin}/api/bots/${botId}/webhook`, botHookRequest({ provider: "webhook", secret, body: "Offline payload", timestamp: String(Math.floor(Date.now() / 1000)) })); expect(result.status).toBe(202);
    const { runId } = await result.json() as { runId: string };
    const history = (await listScheduleFires(scratch.handle.db, userId, ids[0]!, 0, 10))!;
    release.open(); await Promise.all([processFor("worker", settings), processFor("worker", settings)]);
    const tail = await createEventTail({ db: scratch.handle.db, userId, threadId: history[0]!.threadId!, runId });
    const events = []; for await (const event of tail) events.push(event);
    expect(events.at(-1)?.type).toBe("RUN_FINISHED"); expect(requests).toHaveLength(1); expect(requests[0]).toMatchObject({ model: "emulator" });
    for (const id of ids) expect((await listScheduleFires(scratch.handle.db, userId, id, 0, 10))![0]).toMatchObject({ runId, runStatus: "completed" });
  });

  test("timed routine wakeup crosses processes and admits one run with two workers", async () => {
    const due = new Date();
    // Keep the next recurrence beyond this test even when worker startup crosses a clock boundary.
    const cron = `${(due.getUTCMinutes() + 30) % 60} * * * *`;
    const routine = await createSchedule(scratch.handle.db, { userId, botId, threadId, cron, timezone: "UTC", prompt: "Wake through Graphile", nextRunAt: due });
    if (typeof routine === "string") throw new Error(routine);
    await startWorkers();
    await entered.promise;
    const history = (await listScheduleFires(scratch.handle.db, userId, routine.id, 0, 10))!;
    expect(history).toHaveLength(1);
    const runId = history[0]!.runId!;
    const tail = await createEventTail({ db: scratch.handle.db, ...scope(runId) });
    release.open();
    const result = []; for await (const frame of tail) result.push(frame);
    expect(result.at(-1)?.type).toBe("RUN_FINISHED");
    expect(requests).toHaveLength(1);
  });

  test("API restart and reconnect keep a live reasoning run and its persisted cursor", async () => {
    mode = "reasoning"; await startWorkers();
    const runId = crypto.randomUUID(); const response = await submit(runId);
    const stream = frames(response); let cursor: number | undefined;
    for await (const frame of stream) {
      if (frame.event.type === "REASONING_MESSAGE_CONTENT") { cursor = frame.seq; break; }
    }
    expect(cursor).toBeGreaterThan(0);
    await stop(api);
    expect(await getRunForThreadUser(scratch.handle.db, scope(runId))).toMatchObject({ status: "running" });
    const restarted = await processFor("server"); api = restarted.child; origin = restarted.origin;
    const reconnect = await call(`${origin}/api/threads/${threadId}/events?after=${cursor}`);
    release.open(); const replay = await collect(reconnect);
    expect(replay.filter((frame) => frame.event.type === "RUN_FINISHED")).toHaveLength(1);
    expect(replay.every((frame) => frame.seq !== undefined)).toBe(true);
    expect(requests).toHaveLength(1);
    const reasoning = (await loadMessages(scratch.handle.db, scope(runId))).filter((row) => row.role === "reasoning");
    expect(reasoning).toHaveLength(1); expect(reasoning[0]!.content).toMatchObject({ text: "planning", interrupted: false });
    const last = replay.at(-1)!.seq;
    expect(await collect(await call(`${origin}/api/threads/${threadId}/events?after=${last}`))).toEqual([]);
  });

  test("durable Stop crosses processes and closes an open reasoning block once", async () => {
    mode = "reasoning"; await startWorkers();
    const runId = crypto.randomUUID(); const response = await submit(runId);
    const stream = frames(response);
    for await (const frame of stream) if (frame.event.type === "REASONING_MESSAGE_CONTENT") break;
    const stopped = await call(`${origin}/api/threads/${threadId}/runs/${runId}/stop`, { method: "POST" });
    expect(stopped.status).toBe(202); expect(await stopped.json()).toEqual({ status: "stopping" });
    const result = await collect(await call(`${origin}/api/threads/${threadId}/events`));
    expect(result.filter((frame) => frame.event.type === "RUN_ERROR")).toHaveLength(1);
    expect(result.at(-1)!.event.code).toBe("cancelled");
    expect(await getRunForThreadUser(scratch.handle.db, scope(runId))).toMatchObject({ status: "cancelled" });
    const reasoning = (await loadMessages(scratch.handle.db, scope(runId))).find((row) => row.role === "reasoning");
    expect(reasoning?.content).toMatchObject({ text: "planning", interrupted: true });
  });

  test("an approval answer is admitted to a worker and performs its governed effect once", async () => {
    mode = "approval"; release.open();
    await insertPolicyRule(scratch.handle.db, { userId, botId, effect: "ask", match: { tools: ["rename_thread"] } });
    await startWorkers();
    const first = await collect(await submit(crypto.randomUUID()));
    const interrupt = first.at(-1)!.event.outcome.interrupts[0].id;
    const continued = crypto.randomUUID();
    const second = await collect(await submit(continued, [{ interruptId: interrupt, status: "resolved", payload: { approved: true } }]));
    expect(second.at(-1)!.event.type).toBe("RUN_FINISHED");
    expect(second.filter((frame) => frame.event.type === "TOOL_CALL_RESULT")).toHaveLength(1);
    expect(requests).toHaveLength(2);
    const events = await loadThreadEvents(scratch.handle.db, scope(continued));
    expect(events.filter((event) => event.runId === continued && event.type === "RUN_STARTED")).toHaveLength(1);
  });

  test.each(["once", "cron"] as const)("a busy %s routine keeps its snapshot queued and polling tails it after the chat completes", async (kind) => {
    await startWorkers();
    const chatId = crypto.randomUUID();
    const stream = frames(await submit(chatId));
    for await (const frame of stream) if (frame.event.type === "TEXT_MESSAGE_CONTENT") break;
    const head = (await getThreadForUser(scratch.handle.db, { userId, threadId }))!.headMessageId;
    const now = new Date(); const due = new Date(Math.floor(now.getTime() / 300_000) * 300_000);
    const schedule = await createSchedule(scratch.handle.db, {
      userId, botId, threadId, cron: "", timezone: "UTC", prompt: "Queued routine prompt",
      modelId: "routine-model", thinkingLevel: "high", nextRunAt: due,
      triggers: kind === "once" ? [{ type: "once", runAt: due.toISOString() }] : [{ type: "cron", cron: "*/5 * * * *", timezone: "UTC" }],
    });
    if (typeof schedule === "string") throw new Error(schedule);
    await offerDueSchedule(scratch.handle.db, { userId, now, durable: true, minIntervalMs: 300_000, next: nextRoutineRun });
    const fire = (await listScheduleFires(scratch.handle.db, userId, schedule.id, 0, 1))![0]!;
    const runId = fire.runId!;
    expect(await getRunForThreadUser(scratch.handle.db, scope(runId))).toMatchObject({ status: "queued" });
    expect((await getThreadForUser(scratch.handle.db, { userId, threadId }))!.headMessageId).toBe(head);
    // Deliberately omit LISTEN: a lost notification still reaches the same durable frames.
    const tail = await createEventTail({ db: scratch.handle.db, ...scope(runId) });
    release.open(); const result = []; for await (const frame of tail) result.push(frame);
    expect(result.at(-1)?.type).toBe("RUN_FINISHED");
    expect(requests).toHaveLength(2);
    expect(requests[1]).toMatchObject({ model: "routine-model" });
    const rows = await loadMessages(scratch.handle.db, scope(runId));
    const prompt = rows.find((row) => (row.content as { text?: string }).text === "Queued routine prompt");
    expect(prompt?.parentId).toBe(head);
  });
});

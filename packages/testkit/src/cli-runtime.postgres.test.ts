import { createEchoRuntime } from "./echo-runtime.ts";
import { expect, test } from "vitest";
import { and, eq } from "drizzle-orm";
import { createApp } from "@ownbot/server";
import { ApprovalInboxSchema, backgroundJobKey, ChannelRecordSchema, ChannelTaskSchema, ChannelWaitingSchema, PROVIDER_ACTIVITY_TOOL, RUN_AGENT_TOOL, type BackgroundJob } from "@ownbot/contracts";
import { createBot, createDb, deleteUsersByIds, externalEffects, getRunForThreadUser, insertPolicyRule, jobOutbox, listAuditEvents, listThreadInterrupts, loadMessages, runs as storedRuns } from "@ownbot/db";
import type { ProviderEvent } from "@ownbot/adapter-kit";
import { createCliRuntime } from "@ownbot/runner/executor/cli-runtime.ts";
import { RunRegistry } from "@ownbot/runner/executor/run-registry.ts";
import { framesOf } from "@ownbot/runner/executor/internal-runtime.ts";
import { recoverWorkerLeases } from "@ownbot/runner/executor/lease-recovery.ts";
import { createRunWorker } from "@ownbot/runner/services/run-worker.ts";
import type { SandboxLifecycle } from "@ownbot/runner/sandbox/lifecycle.ts";
import { createAppAuth } from "../../../apps/server/src/auth/app-auth.ts";
import { parseAuthSettings } from "../../../apps/server/src/auth/settings.ts";
import { asUser, postRun, runBody, seedActor, signInAs, sseEvents } from "./harness.ts";
import { TEST_AUTH_ENV } from "./test-auth-env.ts";

const enabled = process.env.VERIFY_DATABASE === "1";
const token = "sk-ant-" + "x".repeat(30);

test.skipIf(!enabled).each([
  { name: "run_command", request: { tool: "Bash", input: { command: "printf ok" } } },
  { name: "write_file", request: { tool: "Edit", input: { file_path: "/workspace/notes.md" } } },
  { name: RUN_AGENT_TOOL, request: { tool: RUN_AGENT_TOOL, input: { title: "Open page", kind: "fetch", rawInput: { url: "https://example.com" } } } },
  { name: "fetch_url", request: { tool: "WebFetch", input: { url: "https://BÜCHER.example./page" } } },
  { name: "web_search", request: { tool: "google_web_search", input: { query: "fixture search" } } },
])("a CLI run waits for $name approval and resumes its stored provider session", async ({ name, request }) => {
  const handle = createDb();
  const db = handle.db;
  const userId = await seedActor(db);
  const other = await seedActor(db);
  await signInAs(db, userId, "admin");
  const owner = `actor-${userId}@example.com`;
  const auth = createAppAuth(db, parseAuthSettings({ ...TEST_AUTH_ENV, INITIAL_ADMIN_EMAILS: owner }, () => {}));
  const bot = await createBot(db, { userId, name: "CLI", runtimeKind: "cli", provider: "claude" });
  if (name === "fetch_url" || name === "web_search") {
    await insertPolicyRule(db, { userId, effect: "ask", match: { tools: [name] }, label: "Ask for this tool" });
  }
  const threadId = crypto.randomUUID();
  const runId = crypto.randomUUID();
  const sessions: Array<string | undefined> = [];
  const decisions: Array<[string, boolean]> = [];
  const callApp = (app: ReturnType<typeof createApp>, path: string, actor = userId, body?: unknown) => app.request(path, {
    ...body === undefined ? {} : { method: "POST", body: JSON.stringify(body) },
    headers: { ...asUser(actor), "content-type": "application/json" },
  });
  // The computer confirms native file paths stay in the workspace (its openat2 guard).
  const sandbox = { verifyNativePath: async () => {} } as unknown as SandboxLifecycle;
  const app = () => createApp({ db, auth, durable: false, sandbox, cliRuntime: () => createCliRuntime({
    provider: "claude",
    async start({ sessionId, tools: { mcp } }) {
      sessions.push(sessionId);
      const call = (authorization: string) => mcp.request(new Request("http://localhost/mcp", {
        method: "POST",
        headers: { authorization, "content-type": "application/json", accept: "application/json, text/event-stream" },
        body: JSON.stringify({ jsonrpc: "2.0", id: 1, method: "tools/call", params: { name: "get_current_time", arguments: {} } }),
      }));
      return {
        async *turn(): AsyncGenerator<ProviderEvent> {
          if (!sessionId) {
            yield { type: "session", sessionId: "cli-session-test" };
            yield { type: "activity", id: "local-read", tool: "Read", input: { file_path: "notes.md" }, phase: "started" };
            yield { type: "activity", id: "local-read", tool: "Read", phase: "completed", output: token };
            yield { type: "permission", request: { requestId: "permission-1", ...request } };
            expect((await call("Bearer wrong")).status).toBe(401);
            const response = await call(`Bearer ${mcp.token}`);
            expect(response.status).toBe(200);
            expect(await response.json()).toMatchObject({ result: { isError: false } });
          }
          yield { type: "text", delta: token.slice(0, 15) };
          yield { type: "text", delta: token.slice(15) };
          yield { type: "done" };
        },
        answerPermission: async (id, allowed) => { decisions.push([id, allowed]); },
        close: async () => {},
      };
    },
  }) });
  const message = (text: string) => ({ id: crypto.randomUUID(), role: "user" as const, content: text });

  try {
    const first = app();
    const response = await postRun(first, { userId, botId: bot.id, body: runBody({ runId, threadId, messages: [message("Hello")] }) });
    let permission: string | undefined;
    const frames = [];
    for await (const frame of sseEvents(response)) {
      frames.push(frame);
      const event = frame as unknown as { name?: string; value?: { interruptId?: string } };
      if (event.name !== "ownbot.cli.approval" || !event.value?.interruptId) continue;
      permission = event.value.interruptId;
      expect(await getRunForThreadUser(db, { userId, threadId, runId })).toMatchObject({ status: "running" });
      const inbox = ApprovalInboxSchema.parse(await (await callApp(first, "/api/approvals/inbox")).json());
      expect(inbox.items).toContainEqual(expect.objectContaining({
        interruptId: permission, toolName: name, live: true, arguments: JSON.stringify(name === RUN_AGENT_TOOL ? { ...request.input, provider: "claude" } : request.input),
      }));
      const path = `/api/approvals/inbox/${permission}/answer`;
      expect((await callApp(first, path, other, { approved: true })).status).toBe(404);
      expect((await callApp(first, path, userId, { skipped: true })).status).toBe(400);
      if (name === "fetch_url" || name === "web_search") {
        const rules = `/api/bots/${bot.id}/policy-rules`;
        expect((await callApp(first, rules, other, { tool: name, interruptId: permission })).status).toBe(404);
        expect((await callApp(first, rules, userId, { tool: name, interruptId: crypto.randomUUID() })).status).toBe(404);
        expect((await callApp(first, rules, userId, { tool: name, interruptId: permission, host: "other.com" })).status).toBe(400);
        const allow = await callApp(first, rules, userId, { tool: name, interruptId: permission });
        expect(allow.status).toBe(201);
        expect(await allow.json()).toMatchObject({ rule: { match: {
          tools: [name], ...(name === "fetch_url" ? { hosts: ["xn--bcher-kva.example"] } : {}),
        } } });
        expect((await callApp(first, rules, userId, { tool: name, interruptId: permission })).status).toBe(200);
      }
      const accepted = await callApp(first, path, userId, { approved: true });
      expect(accepted.status).toBe(202);
      expect(await accepted.json()).toMatchObject({ runId, threadId });
    }
    expect(permission).toBeDefined();
    expect(decisions).toEqual([["permission-1", true]]);
    expect(frames.at(-1)?.type).toBe("RUN_FINISHED");
    expect(JSON.stringify(frames)).not.toContain(token);
    expect(JSON.stringify(frames)).not.toContain("cli-session-test");
    expect(JSON.stringify(await loadMessages(db, { userId, threadId }))).toContain("cli-session-test");
    const call = frames.find((frame) => frame.type === "TOOL_CALL_START" && "toolCallName" in frame && frame.toolCallName === PROVIDER_ACTIVITY_TOOL);
    expect(call).toBeDefined();
    const observed = await listAuditEvents(db, { userId, run: { threadId, runId }, outcome: "observed" });
    expect(observed).toEqual([expect.objectContaining({
      eventType: "action.observed", action: "Read", decision: "observed", decisionSource: "provider_observation",
      carriedOut: false, target: { provider: "claude" }, decidedEventId: null,
      toolCallId: call && "toolCallId" in call ? call.toolCallId : undefined,
    })]);
    expect(JSON.stringify(observed)).not.toContain("notes.md");
    const governed = await listAuditEvents(db, { userId, run: { threadId, runId }, tool: name });
    expect(governed).toEqual(expect.arrayContaining([
      expect.objectContaining({ eventType: "action.decided", decision: "ask" }),
      expect.objectContaining({ eventType: "action.approved", decision: "allow" }),
    ]));

    const restarted = app();
    const next = await postRun(restarted, { userId, botId: bot.id, body: runBody({ threadId, messages: [message("Again")] }) });
    const resumed = [];
    for await (const frame of sseEvents(next)) resumed.push(frame);
    expect(resumed.at(-1)?.type).toBe("RUN_FINISHED");
    expect(sessions).toEqual([undefined, "cli-session-test"]);
  } finally {
    await deleteUsersByIds(db, [userId, other]);
    await handle.close();
  }
});

test.skipIf(!enabled).each(["approve", "stop", "confirm", "skip", "stop hand-off", "restart"] as const)(
  "live CLI permission from a group can %s the existing worker run", async (operation) => {
  const handle = createDb();
  const db = handle.db;
  const userId = await seedActor(db);
  const other = await seedActor(db);
  const handOff = operation !== "approve" && operation !== "stop";
  const bot = await createBot(db, { userId, name: "Group CLI", runtimeKind: "cli", provider: "claude" });
  await insertPolicyRule(db, { userId, effect: handOff ? "hand_off" : "ask", match: { tools: ["run_command"] }, label: "Shell changes" });
  const app = createApp({ db });
  const call = async (path: string, method = "GET", body?: unknown, actor = userId) => app.request(path, {
    method, headers: { ...asUser(actor), "content-type": "application/json" },
    ...(body === undefined ? {} : { body: JSON.stringify(body) }),
  });
  const runs = new RunRegistry({ db });
  const received: Array<[string, boolean, string | undefined]> = [];
  let closed = false;
  const starts: Array<string | undefined> = [];
  const makeWorker = (registry: RunRegistry) => createRunWorker({
    db, runs: registry, runtime: framesOf(createEchoRuntime()),
    host: { start: async () => {}, stop: async () => {}, completion: Promise.resolve() },
    cliOwner: async (actor) => actor === userId,
    cliRuntime: () => createCliRuntime({
      provider: "claude",
      async start({ sessionId }) {
        starts.push(sessionId);
        return {
          async *turn(): AsyncGenerator<ProviderEvent> {
            if (!sessionId) {
              yield { type: "session", sessionId: "group-cli-session" };
              yield { type: "permission", request: { requestId: "group-permission", tool: "Bash", input: { command: "printf group" } } };
            }
            yield { type: "text", delta: "Group done" };
            yield { type: "done" };
          },
          async answerPermission(id, allowed, message) { received.push([id, allowed, message]); },
          async close() { closed = true; },
        };
      },
    }),
  });
  const worker = makeWorker(runs);
  const receipt = async (job: BackgroundJob) => {
    const key = backgroundJobKey(job);
    const [row] = await db.select().from(jobOutbox).where(and(eq(jobOutbox.userId, userId), eq(jobOutbox.key, key)));
    if (!row) throw new Error("Missing group job");
    return { userId, key, revision: row.revision };
  };

  try {
    const channel = ChannelRecordSchema.parse(await (await call("/api/channels", "POST", { name: "CLI Group" })).json());
    const group = `/api/channels/${channel.id}`;
    expect((await call(`${group}/members/${bot.id}`, "PUT")).status).toBe(200);
    const queued = ChannelTaskSchema.parse(await (await call(`${group}/tasks`, "POST", {
      recipientBotId: bot.id, text: "Run a group command", operationId: crypto.randomUUID(),
    })).json());
    const job = { name: "channel.task", payload: { userId, taskId: queued.id } } as const;
    await worker.handlers["channel.task"](job.payload, await receipt(job));
    const task = ChannelTaskSchema.parse(await (await call(`${group}/tasks/${queued.id}`)).json());
    const { executionThreadId: threadId, runId } = task;
    if (!threadId || !runId) throw new Error("Missing group run");
    const run = { name: "run.continue", payload: { userId, threadId, runId } } as const;
    const running = worker.handlers["run.continue"](run.payload, await receipt(run));
    try {
      const stream = await call(`/api/threads/${threadId}/events?after=0`);
      let waiting = false;
      for await (const frame of sseEvents(stream)) {
        if ((frame as unknown as { name?: string }).name !== "ownbot.cli.approval") continue;
        const inbox = ChannelWaitingSchema.parse(await (await call(`${group}/waiting`)).json()).items;
        expect(inbox[0]).toMatchObject({ taskId: task.id, toolName: "run_command", threadId, live: true,
          kind: handOff ? "hand_off" : "approval_required" });
        waiting = true;
        expect(received).toEqual([]);
        const path = `/api/approvals/inbox/${inbox[0]!.interruptId}/answer`;
        const answer = handOff ? { doneByPerson: operation !== "skip" } : { approved: true };
        expect((await call(path, "POST", answer, other)).status).toBe(404);
        for (const value of [true, false]) {
          expect((await call(path, "POST", handOff ? { approved: value } : { doneByPerson: value })).status).toBe(400);
        }
        if (operation === "approve") {
          const result = await call(path, "POST", answer);
          expect(result.status).toBe(202);
          expect(await result.json()).toMatchObject({ runId });
        } else if (operation === "confirm" || operation === "skip") {
          const answers = await Promise.all([call(path, "POST", answer), call(path, "POST", answer)]);
          expect(answers.filter(({ status }) => status === 202)).toHaveLength(1);
          expect(answers.find(({ status }) => status !== 202)?.status).toBeOneOf([400, 404]);
        } else if (operation === "restart") {
          await db.update(storedRuns).set({ leaseUntil: new Date(0) }).where(and(eq(storedRuns.threadId, threadId), eq(storedRuns.id, runId)));
          expect(await recoverWorkerLeases(db, userId)).toEqual({ settled: 1, requeued: 0 });
          expect((await call(path, "POST", answer)).status).toBe(404);
        } else {
          expect((await call(`/api/threads/${threadId}/runs/${runId}/stop`, "POST")).status).toBe(202);
        }
      }
      expect(waiting).toBe(true);
    } finally {
      await call(`/api/threads/${threadId}/runs/${runId}/stop`, "POST").catch(() => {});
      await running;
    }
    const completed = operation === "approve" || operation === "confirm" || operation === "skip";
    expect(await getRunForThreadUser(db, { userId, threadId, runId })).toMatchObject({
      status: completed ? "completed" : operation === "restart" ? "failed" : "cancelled",
    });
    if (operation === "stop" || operation === "restart") {
      const history = await call(`/api/threads/${threadId}/messages`);
      expect(history.status).toBe(200);
      const body = await history.json();
      if (operation === "stop") expect(body).not.toHaveProperty("lastRunError");
      else expect(body).toHaveProperty("lastRunError.runId", runId);
    }
    if (operation === "confirm") expect(received).toEqual([["group-permission", false, expect.stringContaining("The person did this themselves")]]);
    // After a lost lease the in-process worker may still decline before it notices; nothing is ever allowed.
    else if (operation === "restart") expect(received.every(([, allowed]) => !allowed)).toBe(true);
    else expect(received).toEqual(completed ? [["group-permission", operation === "approve",
      operation === "approve" ? undefined : "The person denied permission for this action."]] : []);
    if (handOff) {
      const [interrupt] = await listThreadInterrupts(db, { userId, threadId });
      expect(interrupt).toMatchObject({
        status: completed ? "resolved" : "cancelled", decision: operation === "confirm" ? "done_by_person" : completed ? "rejected" : null,
        handOffReason: "A rule hands this kind of action to the person.",
      });
      const [effect] = await db.select().from(externalEffects).where(and(eq(externalEffects.id, interrupt!.effectId!), eq(externalEffects.userId, userId)));
      expect(effect).toMatchObject({ status: operation === "confirm" ? "done_by_person" : "denied", executedRunId: null });
      const audit = await listAuditEvents(db, { userId, run: { threadId, runId }, tool: "run_command" });
      expect(audit.map(({ eventType }) => eventType).sort()).toEqual(["action.decided", "action.hand_off_requested", "action.hand_off_settled"]);
      expect(audit.find(({ eventType }) => eventType === "action.hand_off_settled")).toMatchObject({
        reason: interrupt!.decision ?? "cancelled", target: {}, carriedOut: false,
      });
      expect(JSON.stringify(audit)).not.toContain("printf group");
    }
    expect(closed).toBe(true);
    if (operation === "approve") {
      await runs.drain();
      const restartedRegistry = new RunRegistry({ db });
      const restarted = makeWorker(restartedRegistry);
      try {
        // The finished task posts its result first: a bot runs one group task at a time.
        const result = { name: "channel.result", payload: { userId, taskId: queued.id, runId } } as const;
        await restarted.handlers["channel.result"](result.payload, await receipt(result));
        const next = ChannelTaskSchema.parse(await (await call(`${group}/tasks`, "POST", {
          recipientBotId: bot.id, text: "Continue the group task", operationId: crypto.randomUUID(),
        })).json());
        const dispatch = { name: "channel.task", payload: { userId, taskId: next.id } } as const;
        await restarted.handlers["channel.task"](dispatch.payload, await receipt(dispatch));
        const admitted = ChannelTaskSchema.parse(await (await call(`${group}/tasks/${next.id}`)).json());
        expect(admitted.executionThreadId).toBe(threadId);
        const continuation = { name: "run.continue", payload: { userId, threadId, runId: admitted.runId! } } as const;
        await restarted.handlers["run.continue"](continuation.payload, await receipt(continuation));
        expect(starts).toEqual([undefined, "group-cli-session"]);
      } finally {
        await restartedRegistry.drain();
      }
    }
  } finally {
    await runs.drain();
    await deleteUsersByIds(db, [userId, other]);
    await handle.close();
  }
});

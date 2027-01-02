import { EventType } from "@ag-ui/core";
import { and, eq, inArray } from "drizzle-orm";
import { migrate } from "drizzle-orm/postgres-js/migrator";
import { afterAll, afterEach, beforeAll, beforeEach, describe, expect, onTestFinished, test, vi } from "vitest";
import { backgroundJobKey, ChannelHistorySchema, ChannelRecordSchema, ChannelTaskListSchema, ChannelTaskSchema, ChannelWaitingSchema, type BackgroundJob, type ChannelTask } from "@ownbot/contracts";
import {
  archiveBot, archiveThread, botDeliveries, channelBotThreads, channelTasks, claimMobilePush, createBot, createBotMemory, createDb, deleteThread, deleteUsersByIds,
  getRunForThreadUser, getThreadForUser, hostDeviceKeys, jobOutbox, listBotMemories, listChannelMemories, listThreadInterrupts, mobilePushEvents,
  registerMobilePush, removeChannelMember, requestRunStop,
  runs, saveChannelMemory, threads, updateBot, users, type DatabaseHandle,
} from "@ownbot/db";
import { createScratchDatabase, migrationsFolder, type ScratchDatabase } from "@ownbot/db/migration-test-db";
import { RunRegistry } from "@ownbot/runner/executor/run-registry.ts";
import { framesOf } from "@ownbot/runner/executor/internal-runtime.ts";
import type { RuntimeFactory } from "@ownbot/runner/executor/runtime-registry.ts";
import { createRemoteAgUiRuntime } from "@ownbot/runner/executor/remote-runtime.ts";
import { parseRemoteAgentSettings } from "@ownbot/runner/env.ts";
import { startAgUiEmulator } from "./agui-emulator.ts";
import { CHANNEL_DATA_MARKER, createChannelService } from "@ownbot/runner/services/channels.ts";
/** The group data of a member's turn input: the JSON line after its marker. */
const packetData = (turn: string) => JSON.parse(turn.slice(turn.indexOf(CHANNEL_DATA_MARKER) + CHANNEL_DATA_MARKER.length + 1).split("\n")[0]!);
import { createRunWorker } from "@ownbot/runner/services/run-worker.ts";
import { createApp } from "@ownbot/server";
import { askBefore, asUser, postRun, readSseEvents, runBody, scriptedRuntime, seedActor } from "./harness.ts";
import { scriptTurns, type ScriptedStep } from "../fixtures/scripted-turns.ts";

type SentMessage = { role: string; content: string; tool_call_id?: string };

describe.skipIf(process.env.VERIFY_DATABASE !== "1")("group channel tasks: one chosen bot answers in the channel", () => {
  let scratch: ScratchDatabase;
  let handle: DatabaseHandle;
  let userId: string;
  let strangers: string[];
  let app: ReturnType<typeof createApp>;

  beforeAll(async () => {
    scratch = await createScratchDatabase();
    await migrate(scratch.handle.db, { migrationsFolder });
  });
  afterAll(async () => { await scratch?.drop(); });
  beforeEach(async () => {
    handle = createDb(scratch.url);
    userId = await seedActor(handle.db);
    strangers = [];
    await handle.db.update(users).set({ name: "Owner" }).where(eq(users.id, userId));
    app = createApp({ db: handle.db, durable: true });
  });
  afterEach(async () => {
    vi.unstubAllEnvs();
    // Purging the owner must take channels, tasks, execution threads and runs with it.
    try { await deleteUsersByIds(handle.db, [userId, ...strangers]); }
    finally { await handle.close(); }
  });

  const service = () => createChannelService(handle.db);
  const call = (method: string, path: string, body?: unknown, actor = userId) => app.request(path, {
    method, headers: { ...asUser(actor), "content-type": "application/json" }, ...(body === undefined ? {} : { body: JSON.stringify(body) }),
  });
  async function channelWith(...names: string[]) {
    const channel = ChannelRecordSchema.parse(await (await call("POST", "/api/channels", { name: "Team" })).json());
    const bots = [];
    for (const name of names) {
      const bot = await createBot(handle.db, { userId, name });
      expect((await call("PUT", `/api/channels/${channel.id}/members/${bot.id}`)).status).toBe(200);
      bots.push(bot);
    }
    return { channel, bots };
  }
  async function assign(channelId: string, body: { recipientBotId: string; text: string; operationId: string }, status = 201) {
    const response = await call("POST", `/api/channels/${channelId}/tasks`, body);
    expect(response.status).toBe(status);
    return ChannelTaskSchema.parse(await response.json());
  }
  const readTask = async (task: ChannelTask) => ChannelTaskSchema.parse(await (await call("GET", `/api/channels/${task.channelId}/tasks/${task.id}`)).json());
  const history = async (channelId: string) => ChannelHistorySchema.parse(await (await call("GET", `/api/channels/${channelId}/messages`)).json()).messages;

  async function job(input: BackgroundJob) {
    const [row] = await handle.db.select().from(jobOutbox).where(and(eq(jobOutbox.userId, userId), eq(jobOutbox.key, backgroundJobKey(input))));
    return row && { ...row, receipt: { userId, key: row.key, revision: row.revision } };
  }
  async function requireJob(input: BackgroundJob) {
    const row = await job(input);
    if (!row) throw new Error(`Expected a durable ${input.name} job`);
    return row;
  }
  const worker = (runtime: ReturnType<typeof scriptedRuntime>["runtime"], remoteRuntime?: RuntimeFactory) => {
    const { handlers, wakeRun } = createRunWorker({
      db: handle.db, runtime, remoteRuntime, runs: new RunRegistry({ db: handle.db }), host: { async start() {}, async stop() {}, completion: Promise.resolve() },
    });
    return Object.assign(handlers, { wakeRun });
  };
  async function emulated(steps: ScriptedStep[]) {
    const emulator = scriptTurns(steps);
    onTestFinished(() => emulator.stop());
    const runtime = framesOf(emulator.runtime({ model: "emulator" }));
    return { emulator, handlers: worker(runtime), runtime };
  }
  type Handlers = ReturnType<typeof worker>;
  async function dispatch(handlers: Handlers, task: ChannelTask) {
    const payload = { userId, taskId: task.id };
    await handlers["channel.task"](payload, (await requireJob({ name: "channel.task", payload })).receipt);
    return readTask(task);
  }
  async function runOnce(handlers: Handlers, threadId: string, runId: string) {
    const payload = { userId, threadId, runId };
    await handlers["run.continue"](payload, (await requireJob({ name: "run.continue", payload })).receipt);
  }
  // A resumed run is an interactive turn: it starts right after admission, without a durable job.
  async function resumeOnce(handlers: Handlers, threadId: string, runId: string) {
    const payload = { userId, threadId, runId };
    expect(await job({ name: "run.continue", payload })).toBeUndefined();
    await handlers.wakeRun(payload);
  }
  async function postResult(handlers: Handlers, task: ChannelTask, runId: string) {
    const payload = { userId, taskId: task.id, runId };
    const { receipt } = await requireJob({ name: "channel.result", payload });
    // A retried delivery of the same job writes the result once.
    await Promise.all([handlers["channel.result"](payload, receipt), handlers["channel.result"](payload, receipt)]);
    await handlers["channel.result"](payload, receipt);
    return readTask(task);
  }
  const answer = (text: string): ScriptedStep => ({ response: { kind: "stream", chunks: [text] } });
  const memoryCall = (id: string, name: string, args: unknown) => ({ id, name, arguments: JSON.stringify(args) });
  const memoryCalls = (...calls: ReturnType<typeof memoryCall>[]): ScriptedStep => ({ response: { kind: "tool-calls", calls } });
  const userTurns = (messages: SentMessage[]) => messages.filter((message) => message.role === "user").map((message) => message.content);
  async function runBots() {
    return (await handle.db.select({ botId: threads.botId }).from(runs).innerJoin(threads, eq(threads.id, runs.threadId)).where(eq(threads.userId, userId))).map((row) => row.botId);
  }

  test("queues one group reply alert when the result is visible in group history", async () => {
    vi.stubEnv("OWNBOT_MOBILE_PUSH_ENABLED", "true");
    const [device] = await handle.db.insert(hostDeviceKeys).values({ userId, name: "Fixture phone", keyHash: crypto.randomUUID(),
      expiresAt: new Date(Date.now() + 60_000) }).returning();
    await registerMobilePush(handle.db, userId, device!.id, "ExpoPushToken[group-alert-fixture]");
    const { handlers } = await emulated([answer("Draft ready.")]);
    const { channel, bots: [writer] } = await channelWith("Writer");
    const task = await assign(channel.id, { recipientBotId: writer!.id, text: "Write a draft", operationId: "notify-group" });
    const admitted = await dispatch(handlers, task);
    await runOnce(handlers, admitted.executionThreadId!, admitted.runId!);
    const draftAlerts = () => handle.db.select().from(mobilePushEvents).where(eq(mobilePushEvents.userId, userId));
    expect(await draftAlerts()).toEqual([]);

    const result = await postResult(handlers, task, admitted.runId!);
    expect(result.resultMessageId).toEqual(expect.any(String));
    const alerts = await draftAlerts();
    expect(alerts).toHaveLength(1);
    const scope = { userId, eventId: alerts[0]!.id };
    const { receipt } = await requireJob({ name: "push.send", payload: scope });
    const batch = await claimMobilePush(handle.db, scope, receipt, true);
    expect(batch).toMatchObject({ groupId: channel.id, groupMessageId: result.resultMessageId, kind: "reply", unread: 1 });
  });

  test("posting a result wakes tasks that retried before the channel place was released", async () => {
    const { handlers } = await emulated([answer("First answer.")]);
    const { channel, bots: [member] } = await channelWith("Writer");
    const recipientBotId = member!.id;
    const active = await dispatch(handlers, await assign(channel.id, { recipientBotId, text: "First", operationId: "first" }));
    const next = await assign(channel.id, { recipientBotId, text: "Second", operationId: "second" });
    const jobKey = { name: "channel.task", payload: { userId, taskId: next.id } } as const;
    expect((await dispatch(handlers, next)).status).toBe("queued");
    const whileRunning = await requireJob(jobKey);
    expect(whileRunning.availableAt.getTime() - whileRunning.updatedAt.getTime()).toBe(30_000);

    await runOnce(handlers, active.executionThreadId!, active.runId!);
    expect((await requireJob(jobKey)).revision).toBe(whileRunning.revision + 1);
    expect((await dispatch(handlers, next)).status).toBe("queued");
    const beforeResult = await requireJob(jobKey);

    await postResult(handlers, active, active.runId!);
    const ready = await requireJob(jobKey);
    expect(ready.revision).toBe(beforeResult.revision + 1);
    expect(ready.availableAt).toEqual(ready.updatedAt);
    expect((await dispatch(handlers, next)).status).toBe("admitted");
  });

  test("runs only the chosen member on the shared history and posts its answer as that bot", async () => {
    const { emulator, handlers } = await emulated([answer("Draft ready."), answer("Shorter draft.")]);
    const { channel, bots: [writer, reviewer, idle] } = await channelWith("Writer", "Reviewer", "Idle");
    expect((await call("POST", `/api/channels/${channel.id}/messages`, { text: "Kickoff from the owner" })).status).toBe(201);
    await service().postNote({ kind: "bot", userId, botId: reviewer!.id }, channel.id, "Reviewer notes");

    const body = { recipientBotId: writer!.id.toUpperCase(), text: "Writer, draft the summary", operationId: "op-1" };
    const task = await assign(channel.id, body);
    expect(task).toMatchObject({
      status: "queued", recipientBotId: writer!.id, runId: null, executionThreadId: null, resultMessageId: null,
      request: { seq: 3, author: { kind: "person", userId, name: "Owner" }, text: body.text },
    });
    // The same operation is answered from the first commit; another payload under its id conflicts.
    expect((await assign(channel.id, body, 200)).id).toBe(task.id);
    for (const changed of [{ ...body, text: "Other" }, { ...body, recipientBotId: reviewer!.id }]) {
      const response = await call("POST", `/api/channels/${channel.id}/tasks`, changed);
      expect([response.status, await response.json()]).toEqual([409, { error: "operation_conflict" }]);
    }
    expect(await history(channel.id)).toHaveLength(3);
    expect(await handle.db.select().from(channelTasks).where(eq(channelTasks.userId, userId))).toHaveLength(1);

    const admitted = await dispatch(handlers, task);
    expect(admitted).toMatchObject({ status: "admitted", runId: expect.any(String), executionThreadId: expect.any(String) });
    const [thread] = await handle.db.select().from(threads).where(eq(threads.id, admitted.executionThreadId!));
    expect(thread).toMatchObject({ botId: writer!.id, title: "# Team", archivedAt: null });
    // The execution thread is not a chat: neither the bot's chats nor the chat list show it.
    const listed = async (path: string) => ((await (await call("GET", path)).json()) as { threads: { id: string }[] }).threads.map((row) => row.id);
    expect(await listed(`/api/bots/${writer!.id}/threads`)).not.toContain(admitted.executionThreadId);
    expect(await listed("/api/threads")).not.toContain(admitted.executionThreadId);
    expect((await call("GET", `/api/threads/${admitted.executionThreadId}`)).status).toBe(200);
    await runOnce(handlers, admitted.executionThreadId!, admitted.runId!);

    const sent = (emulator.requests[0]!.body as { messages: SentMessage[] }).messages;
    const [turn] = userTurns(sent);
    expect(userTurns(sent)).toHaveLength(1);
    expect(packetData(turn!)).toEqual({
      type: "ownbot.channel_task",
      channel: { id: channel.id, name: "Team", instructions: "", leadBotId: null },
      recipient: { botId: writer!.id, name: "Writer" },
      members: [{ botId: writer!.id, name: "Writer" }, { botId: reviewer!.id, name: "Reviewer" }, { botId: idle!.id, name: "Idle" }],
      task: { id: task.id, kind: "request", requestedBy: null },
      earlierMessagesOmitted: false,
      history: [
        { id: expect.any(String), seq: 1, author: { kind: "person", userId, name: "Owner" }, text: "Kickoff from the owner", createdAt: expect.any(String) },
        { id: expect.any(String), seq: 2, author: { kind: "bot", botId: reviewer!.id, name: "Reviewer" }, text: "Reviewer notes", createdAt: expect.any(String) },
      ],
      request: { id: task.request.id, seq: 3, author: { kind: "person", userId, name: "Owner" }, text: body.text, createdAt: expect.any(String) },
    });
    // Nor is it the bot's latest chat: the sidebar preview never shows a group turn's input.
    const listedBots = await (await call("GET", "/api/bots")).json() as { bots: { id: string; lastMessagePreview: string | null }[] };
    expect(listedBots.bots.find((bot) => bot.id === writer!.id)?.lastMessagePreview).toBeNull();
    // The history is conversation data, never part of the system prompt.
    expect(sent.filter((message) => message.role === "system").some((message) => message.content.includes("Reviewer notes"))).toBe(false);

    const done = await postResult(handlers, task, admitted.runId!);
    expect(done).toMatchObject({ status: "completed", discardReason: null, resultMessageId: expect.any(String) });
    expect((await history(channel.id)).at(-1)).toMatchObject({ id: done.resultMessageId, seq: 4, author: { kind: "bot", botId: writer!.id, name: "Writer" }, text: "Draft ready." });
    // Only the chosen bot ran; the result started no run, task or delivery for anyone.
    expect(await runBots()).toEqual([writer!.id]);
    expect(await handle.db.select().from(channelTasks).where(eq(channelTasks.userId, userId))).toHaveLength(1);
    expect(await handle.db.select().from(botDeliveries).where(eq(botDeliveries.userId, userId))).toEqual([]);
    expect(await handle.db.select().from(channelBotThreads).where(inArray(channelBotThreads.botId, [reviewer!.id, idle!.id]))).toEqual([]);

    // The next task reuses the pair's thread and carries only what happened since the previous request.
    expect((await call("POST", `/api/channels/${channel.id}/messages`, { text: "Keep it short" })).status).toBe(201);
    const next = await dispatch(handlers, await assign(channel.id, { recipientBotId: writer!.id, text: "Now shorten it", operationId: "op-2" }));
    expect(next.executionThreadId).toBe(admitted.executionThreadId);
    await runOnce(handlers, next.executionThreadId!, next.runId!);
    const second = userTurns((emulator.requests[1]!.body as { messages: SentMessage[] }).messages);
    expect(second[0]).toBe(turn);
    expect(packetData(second[1]!)).toMatchObject({
      earlierMessagesOmitted: false,
      history: [{ seq: 4, author: { kind: "bot", botId: writer!.id }, text: "Draft ready." }, { seq: 5, text: "Keep it short" }],
      request: { seq: 6, text: "Now shorten it" },
    });
    expect(await postResult(handlers, next, next.runId!)).toMatchObject({ status: "completed" });
    expect((await history(channel.id)).map((message) => message.author.kind === "bot" ? message.author.name : "Owner")).toEqual([
      "Owner", "Reviewer", "Owner", "Writer", "Owner", "Owner", "Writer",
    ]);
    expect(await runBots()).toEqual([writer!.id, writer!.id]);
    expect(emulator.requests).toHaveLength(2);

    // The pair's execution thread keeps every task: it can be neither archived nor deleted.
    expect(await archiveThread(handle.db, { userId, threadId: thread!.id })).toBeUndefined();
    expect(await deleteThread(handle.db, { userId, threadId: thread!.id })).toBe(false);
  });

  test("isolated group memories stay in that group while the bot's essential memories reach its turn", async () => {
    vi.stubEnv("TOOL_POLICY_MODE", "always_allow");
    const { channel, bots: [writer] } = await channelWith("Writer");
    const botId = writer!.id;
    const botScope = { userId, botId };
    const channelScope = { userId, channelId: channel.id };
    expect((await call("PATCH", `/api/channels/${channel.id}`, { isolated: true })).status).toBe(200);
    const other = await service().create(userId, "Other group", true);
    const otherFact = "The other group's launch is on Sunday.";
    const otherMemory = await saveChannelMemory(handle.db, { userId, channelId: other.id, text: otherFact, botId: null });
    if (otherMemory.status !== "saved") throw new Error("Could not seed the other group's memory.");

    const botFact = "The launch checklist uses plain text.";
    const groupFact = "This group's launch is on Thursday.";
    const steps = [memoryCalls(memoryCall("remember-bot", "remember", { text: botFact })), answer("Saved.")];
    const { emulator, handlers, runtime } = await emulated(steps);
    const chatApp = createApp({ db: handle.db, durable: false, runtime, async titleThread() {} });
    const messagesAt = (index: number) => (emulator.requests[index]!.body as { messages: SentMessage[] }).messages;
    const toolResult = (id: string) => messagesAt(emulator.requests.length - 1).find((message) => message.tool_call_id === id)!.content;
    const chat = async () => {
      const threadId = crypto.randomUUID();
      const response = await postRun(chatApp, { ...botScope, body: runBody({
        threadId, messages: [{ id: crypto.randomUUID(), role: "user", content: "Check the saved facts." }],
      }) });
      expect(response.status).toBe(200);
      expect((await readSseEvents(response)).at(-1)).toMatchObject({ type: EventType.RUN_FINISHED });
      return threadId;
    };
    const group = async (operationId: string) => {
      const task = await dispatch(handlers, await assign(channel.id, { recipientBotId: botId, text: "Check the group facts.", operationId }));
      await runOnce(handlers, task.executionThreadId!, task.runId!);
      expect(await postResult(handlers, task, task.runId!)).toMatchObject({ status: "completed" });
      return task.executionThreadId!;
    };

    await chat();
    const [botMemory] = await listBotMemories(handle.db, botScope);
    expect(botMemory).toMatchObject({ text: botFact, inclusion: "essential", userControlled: false });
    steps.push(memoryCalls(
      memoryCall("remember-group", "remember", { text: groupFact }),
      memoryCall("edit-bot", "remember", { text: "Rewritten launch checklist.", memoryId: botMemory!.id }),
      memoryCall("remember-site", "remember", { text: "The launch website.", site: null }),
      memoryCall("forget-bot", "tool_call", { id: "forget_memory", arguments: { memoryId: botMemory!.id } }),
      memoryCall("forget-other", "tool_call", { id: "forget_memory", arguments: { memoryId: otherMemory.memory.id } }),
      memoryCall("search-group", "search_memories", { query: "launch" }),
    ), answer("Checked."));
    const groupStart = emulator.requests.length;
    const groupThreadId = await group("isolated-1");
    expect(userTurns(messagesAt(groupStart)).at(-1)).toContain(botFact);
    expect(await getThreadForUser(handle.db, { userId, threadId: groupThreadId })).toMatchObject({
      memoryDelivered: { memories: [{ id: botMemory!.id, text: botFact }] },
    });
    const groupMemories = await listChannelMemories(handle.db, channelScope);
    expect(groupMemories).toEqual([expect.objectContaining({ text: groupFact, createdByBotId: botId })]);
    const [groupMemory] = groupMemories;
    expect(JSON.parse(toolResult("remember-group"))).toMatchObject({ memoryId: groupMemory!.id, scope: "channel" });
    for (const id of ["edit-bot", "remember-site"]) expect(toolResult(id)).toContain("without memoryId or site");
    for (const id of ["forget-bot", "forget-other"]) expect(toolResult(id)).toContain("No group memory has this id");
    expect(JSON.parse(toolResult("search-group"))).toMatchObject({ memories: [
      { memoryId: groupMemory!.id, text: groupFact, scope: "channel" },
      { memoryId: botMemory!.id, text: botFact, scope: "bot" },
    ] });
    expect(await listBotMemories(handle.db, botScope)).toEqual([botMemory]);
    expect(await listChannelMemories(handle.db, { userId, channelId: other.id })).toEqual([otherMemory.memory]);

    steps.push(memoryCalls(memoryCall("search-private", "search_memories", { query: "launch" })), answer("Checked privately."));
    const chatStart = emulator.requests.length;
    expect(await chat()).not.toBe(groupThreadId);
    expect(userTurns(messagesAt(chatStart)).at(-1)).toContain(botFact);
    expect(JSON.stringify(messagesAt(chatStart))).not.toContain(groupFact);
    expect(JSON.parse(toolResult("search-private"))).toMatchObject({ memories: [{ memoryId: botMemory!.id, text: botFact }] });

    steps.push(memoryCalls(memoryCall("forget-group", "tool_call", { id: "forget_memory", arguments: { memoryId: groupMemory!.id } })), answer("Forgotten."));
    const nextGroupStart = emulator.requests.length;
    expect(await group("isolated-2")).toBe(groupThreadId);
    const turn = userTurns(messagesAt(nextGroupStart)).at(-1)!;
    expect(packetData(turn).savedGroupMemories).toEqual([groupFact]);
    expect(turn.split(groupFact)).toHaveLength(2);
    expect(JSON.parse(toolResult("forget-group"))).toMatchObject({ forgotten: true, scope: "channel" });
    expect(await listChannelMemories(handle.db, channelScope)).toEqual([]);
    expect(await listBotMemories(handle.db, botScope)).toEqual([botMemory]);
  });

  test("a non-isolated group receives the bot's essential memories and saves new facts to its bot memory", async () => {
    vi.stubEnv("TOOL_POLICY_MODE", "always_allow");
    const { channel, bots: [writer] } = await channelWith("Writer");
    const scope = { userId, botId: writer!.id };
    const botFact = "The release notes use Markdown.";
    const newFact = "The release checklist lives in the handbook.";
    expect(await createBotMemory(handle.db, { ...scope, text: botFact })).toMatchObject({ status: "saved" });
    const { emulator, handlers } = await emulated([
      memoryCalls(memoryCall("remember", "remember", { text: newFact })), answer("Saved."),
    ]);
    const task = await dispatch(handlers, await assign(channel.id, { recipientBotId: scope.botId, text: "Save the checklist location.", operationId: "shared" }));
    await runOnce(handlers, task.executionThreadId!, task.runId!);
    expect(await postResult(handlers, task, task.runId!)).toMatchObject({ status: "completed" });
    const sent = (emulator.requests[0]!.body as { messages: SentMessage[] }).messages;
    expect(userTurns(sent).at(-1)).toContain(botFact);
    expect(await listBotMemories(handle.db, scope)).toEqual(expect.arrayContaining([
      expect.objectContaining({ text: botFact }),
      expect.objectContaining({ text: newFact, origin: "automatic", sourceRunId: task.runId }),
    ]));
    expect(await listChannelMemories(handle.db, { userId, channelId: channel.id })).toEqual([]);
  });

  test("refuses other owners, non-members and unusable recipients without writing anything", async () => {
    const stranger = await seedActor(handle.db);
    strangers.push(stranger);
    const { channel, bots: [member, archived, remote] } = await channelWith("Member", "Archived", "Remote");
    const task = await assign(channel.id, { recipientBotId: member!.id, text: "Hello", operationId: "op" });
    const outsider = await createBot(handle.db, { userId, name: "Outsider" });
    const foreign = await createBot(handle.db, { userId: stranger, name: "Foreign" });
    await archiveBot(handle.db, { userId, botId: archived!.id });
    await updateBot(handle.db, { userId, botId: remote!.id, fields: { runtimeKind: "agui_remote", runtimeEndpointUrl: "http://127.0.0.1:9/agent" } });
    const before = await history(channel.id);

    const post = async (recipientBotId: string, operationId: string, actor = userId) => {
      const response = await call("POST", `/api/channels/${channel.id}/tasks`, { recipientBotId, text: "Do it", operationId }, actor);
      return [response.status, await response.json()];
    };
    for (const recipient of [foreign.id, crypto.randomUUID(), "nope"]) expect(await post(recipient, `x-${recipient.length}`)).toEqual([404, { error: "not_found" }]);
    expect(await post(outsider.id, "a")).toEqual([409, { error: "not_channel_member" }]);
    expect(await post(archived!.id, "b")).toEqual([409, { error: "bot_archived" }]);
    // Another owner sees nothing: not the channel, not the task, not even with its own bot.
    expect(await post(member!.id, "d", stranger)).toEqual([404, { error: "not_found" }]);
    expect(await post(foreign.id, "e", stranger)).toEqual([404, { error: "not_found" }]);
    const peek = await call("GET", `/api/channels/${channel.id}/tasks/${task.id}`, undefined, stranger);
    expect([peek.status, await peek.json()]).toEqual([404, { error: "not_found" }]);
    for (const bad of ["nope", crypto.randomUUID()]) expect((await call("GET", `/api/channels/${channel.id}/tasks/${bad}`)).status).toBe(404);
    // The body names no author and needs a well-formed operation id.
    for (const body of [
      { recipientBotId: member!.id, text: "Hi", operationId: "has space" },
      { recipientBotId: member!.id, text: "Hi" },
      { recipientBotId: member!.id, text: "  ", operationId: "f" },
      { recipientBotId: member!.id, text: "Hi", operationId: "g", author: { kind: "bot", botId: member!.id } },
    ]) expect((await call("POST", `/api/channels/${channel.id}/tasks`, body)).status).toBe(400);
    expect(await history(channel.id)).toEqual(before);
    expect(await handle.db.select().from(channelTasks).where(eq(channelTasks.userId, userId))).toHaveLength(1);
    // The database refuses a task whose recipient belongs to another owner.
    await expect(handle.db.insert(channelTasks).values({
      userId, channelId: channel.id, recipientBotId: foreign.id, operationId: "forged", requestMessageId: task.request.id, requestSeq: task.request.seq,
    })).rejects.toThrow();
    expect((await post(remote!.id, "c"))[0]).toBe(201);
  });

  test("discards tasks for removed and archived members and keeps tasks across a switch to remote", async () => {
    const handlers = worker(scriptedRuntime().runtime);
    const { channel, bots: [removed, archived, remote] } = await channelWith("Removed", "Archived", "Remote");
    const tasks = [
      await assign(channel.id, { recipientBotId: removed!.id, text: "One", operationId: "one" }),
      await assign(channel.id, { recipientBotId: archived!.id, text: "Two", operationId: "two" }),
      await assign(channel.id, { recipientBotId: remote!.id, text: "Three", operationId: "three" }),
    ];
    expect(await removeChannelMember(handle.db, { userId, channelId: channel.id, botId: removed!.id })).toBeTruthy();
    await archiveBot(handle.db, { userId, botId: archived!.id });
    await updateBot(handle.db, { userId, botId: remote!.id, fields: { runtimeKind: "agui_remote", runtimeEndpointUrl: "http://127.0.0.1:9/agent" } });
    for (const task of tasks.slice(0, 2)) {
      expect(await dispatch(handlers, task)).toMatchObject({ status: "discarded", discardReason: "recipient_unavailable", runId: null, executionThreadId: null });
      expect((await requireJob({ name: "channel.task", payload: { userId, taskId: task.id } })).operation).toBe("cancel");
    }
    expect(await dispatch(handlers, tasks[2]!)).toMatchObject({ status: "admitted", recipientBotId: remote!.id });
    expect(await runBots()).toEqual([remote!.id]);
    expect(await history(channel.id)).toHaveLength(3);
  });

  test("dispatches a remote group turn to the fake agent and posts its attributed reply once", async () => {
    const emulator = await startAgUiEmulator({ kind: "replay", frames: [
      { type: EventType.RUN_STARTED, threadId: "wire", runId: "wire" },
      { type: EventType.TEXT_MESSAGE_START, messageId: "answer", role: "assistant" },
      { type: EventType.TEXT_MESSAGE_CONTENT, messageId: "answer", delta: "Remote member's answer." },
      { type: EventType.TEXT_MESSAGE_END, messageId: "answer" },
      { type: EventType.RUN_FINISHED, threadId: "wire", runId: "wire" },
    ] });
    onTestFinished(() => emulator.stop());
    const settings = parseRemoteAgentSettings({ REMOTE_AGENT_PRIVATE_ORIGINS: emulator.origin });
    const handlers = worker(scriptedRuntime().runtime, (bot) => createRemoteAgUiRuntime({ bot, settings }));
    const { channel, bots: [remote] } = await channelWith("Remote");
    await updateBot(handle.db, { userId, botId: remote!.id, fields: { runtimeKind: "agui_remote", runtimeEndpointUrl: emulator.url } });
    const task = await dispatch(handlers, await assign(channel.id, { recipientBotId: remote!.id, text: "Summarize the plan.", operationId: "remote" }));
    await runOnce(handlers, task.executionThreadId!, task.runId!);
    expect(await postResult(handlers, task, task.runId!)).toMatchObject({ status: "completed" });
    expect(emulator.requests).toHaveLength(1);
    expect(JSON.stringify(emulator.requests[0]!.body?.messages)).toContain("Summarize the plan.");
    expect(JSON.stringify(emulator.requests[0]!.body?.messages)).not.toContain("Manage this group's routines");
    expect((await history(channel.id)).filter(({ text }) => text === "Remote member's answer.")).toHaveLength(1);
  });

  test("a stopped task ends cancelled without calling the model and posts nothing in the group", async () => {
    const handlers = worker(scriptedRuntime().runtime);
    const { channel, bots: [writer] } = await channelWith("Writer");
    const task = await dispatch(handlers, await assign(channel.id, { recipientBotId: writer!.id, text: "Start", operationId: "stop" }));
    const scope = { userId, threadId: task.executionThreadId!, runId: task.runId! };
    expect(await requestRunStop(handle.db, scope)).toBe("requested");
    await runOnce(handlers, scope.threadId, scope.runId);
    expect(await getRunForThreadUser(handle.db, scope)).toMatchObject({ status: "cancelled" });
    const done = await postResult(handlers, task, scope.runId);
    // A person's Stop says nothing in the group; the task shows Stopped and waits with Continue.
    expect(done).toMatchObject({ status: "cancelled", resultMessageId: null, discardReason: null });
    expect((await history(channel.id)).filter((row) => row.author.kind === "bot")).toEqual([]);
    expect(await runBots()).toEqual([writer!.id]);
  });

  test("defers the next task during approval and finishes the task with the approved continuation", async () => {
    vi.stubEnv("TOOL_POLICY_MODE", "rules");
    await askBefore(handle.db, userId, ["channel_remember"]);
    const { emulator, handlers } = await emulated([
      { response: { kind: "tool-calls", text: [], calls: [{ id: "call_remember", name: "channel_remember", arguments: '{"text":"Drafts are reviewed on Fridays."}' }] } },
      answer("Done."),
    ]);
    const { channel, bots: [writer] } = await channelWith("Writer");
    const first = await dispatch(handlers, await assign(channel.id, { recipientBotId: writer!.id, text: "Remember the review day and report", operationId: "first" }));
    const threadId = first.executionThreadId!;
    await runOnce(handlers, threadId, first.runId!);
    const [interrupt] = await listThreadInterrupts(handle.db, { userId, threadId, open: true });
    expect(interrupt).toMatchObject({ runId: first.runId, status: "pending" });
    // Waiting for approval is not a result.
    expect(await job({ name: "channel.result", payload: { userId, taskId: first.id, runId: first.runId! } })).toBeUndefined();
    expect(await readTask(first)).toMatchObject({ status: "admitted", resultMessageId: null });

    const second = await assign(channel.id, { recipientBotId: writer!.id, text: "Then this", operationId: "second" });
    expect(await dispatch(handlers, second)).toMatchObject({ status: "queued", runId: null });
    expect((await requireJob({ name: "channel.task", payload: { userId, taskId: second.id } })).operation).toBe("enqueue");

    const resumedId = crypto.randomUUID();
    const response = await postRun(app, { userId, botId: writer!.id, body: runBody({
      threadId, runId: resumedId, messages: [], resume: [{ interruptId: interrupt!.id, status: "resolved", payload: { approved: true } }],
    }) });
    expect(response.status).toBe(200);
    expect(await readTask(first)).toMatchObject({ status: "admitted", runId: resumedId });
    await resumeOnce(handlers, threadId, resumedId);
    expect((await readSseEvents(response)).at(-1)).toMatchObject({ type: EventType.RUN_FINISHED });
    const done = await postResult(handlers, first, resumedId);
    expect(done).toMatchObject({ status: "completed", runId: resumedId });
    expect((await history(channel.id)).at(-1)).toMatchObject({ id: done.resultMessageId, author: { kind: "bot", botId: writer!.id }, text: "Done." });
    expect(emulator.requests).toHaveLength(2);

    expect(await dispatch(handlers, second)).toMatchObject({ status: "admitted", executionThreadId: threadId });
  });

  test("an approval a member's run waits for shows in its group with the call, and an answer from the group finishes the task", async () => {
    vi.stubEnv("TOOL_POLICY_MODE", "rules");
    await askBefore(handle.db, userId, ["channel_remember"]);
    const { handlers } = await emulated([
      { response: { kind: "tool-calls", text: [], calls: [{ id: "call_remember", name: "channel_remember", arguments: '{"text":"Drafts are reviewed on Fridays."}' }] } },
      answer("Remembered."),
    ]);
    const { channel, bots: [writer] } = await channelWith("Writer");
    const waiting = async (actor = userId) => call("GET", `/api/channels/${channel.id}/waiting`, undefined, actor);
    expect(await (await waiting()).json()).toEqual({ items: [] });
    const task = await dispatch(handlers, await assign(channel.id, { recipientBotId: writer!.id, text: "Remember the review day", operationId: "remember" }));
    await runOnce(handlers, task.executionThreadId!, task.runId!);
    const listed = ChannelWaitingSchema.parse(await (await waiting()).json()).items;
    expect(listed).toEqual([expect.objectContaining({
      kind: "approval_required", taskId: task.id, botId: writer!.id, threadId: task.executionThreadId, toolName: "channel_remember",
      arguments: '{"text":"Drafts are reviewed on Fridays."}', answerTogether: false,
    })]);
    const stranger = await seedActor(handle.db); strangers.push(stranger);
    expect((await waiting(stranger)).status).toBe(404);

    // Answered from the group through Approvals: the task follows the run that finishes it.
    const answered = await call("POST", `/api/approvals/inbox/${listed[0]!.interruptId}/answer`, { approved: true });
    expect(answered.status).toBe(202);
    const { runId } = await answered.json() as { runId: string };
    expect(await readTask(task)).toMatchObject({ status: "admitted", runId });
    expect(await (await waiting()).json()).toEqual({ items: [] });
    await resumeOnce(handlers, task.executionThreadId!, runId);
    const done = await postResult(handlers, task, runId);
    expect((await history(channel.id)).at(-1)).toMatchObject({ id: done.resultMessageId, text: "Remembered." });
  });

  test("a group approval for tool_call shows the target tool and its unwrapped arguments", async () => {
    vi.stubEnv("TOOL_POLICY_MODE", "always_allow");
    await askBefore(handle.db, userId, ["channel_result"]);
    const toolCallId = "wrapped-group-result";
    const args = { text: "The draft is ready." };
    const emulator = await startAgUiEmulator({ kind: "replay", frames: [
      { type: EventType.RUN_STARTED, threadId: "wire", runId: "wire" },
      { type: EventType.TOOL_CALL_START, toolCallId, toolCallName: "tool_call" },
      { type: EventType.TOOL_CALL_ARGS, toolCallId, delta: JSON.stringify({ id: "channel_result", arguments: args }) },
      { type: EventType.TOOL_CALL_END, toolCallId },
      { type: EventType.RUN_FINISHED, threadId: "wire", runId: "wire" },
    ] });
    onTestFinished(() => emulator.stop());
    const settings = parseRemoteAgentSettings({ REMOTE_AGENT_PRIVATE_ORIGINS: emulator.origin });
    const handlers = worker(scriptedRuntime().runtime, (bot) => createRemoteAgUiRuntime({ bot, settings }));
    const { channel, bots: [writer] } = await channelWith("Writer");
    await updateBot(handle.db, { userId, botId: writer!.id, fields: { runtimeKind: "agui_remote", runtimeEndpointUrl: emulator.url } });
    const task = await dispatch(handlers, await assign(channel.id, { recipientBotId: writer!.id, text: "Write a draft", operationId: "wrapped" }));
    await runOnce(handlers, task.executionThreadId!, task.runId!);
    const response = await call("GET", `/api/channels/${channel.id}/waiting`);
    expect(ChannelWaitingSchema.parse(await response.json()).items).toEqual([expect.objectContaining({
      kind: "approval_required", taskId: task.id, toolName: "channel_result", arguments: JSON.stringify(args),
    })]);
  });

  test("keeps the run's outcome but writes nothing when the bot left the channel before its result", async () => {
    const { handlers } = await emulated([answer("Late answer.")]);
    const { channel, bots: [writer] } = await channelWith("Writer");
    const task = await dispatch(handlers, await assign(channel.id, { recipientBotId: writer!.id, text: "Work", operationId: "late" }));
    await runOnce(handlers, task.executionThreadId!, task.runId!);
    expect(await removeChannelMember(handle.db, { userId, channelId: channel.id, botId: writer!.id })).toBeTruthy();
    expect(await postResult(handlers, task, task.runId!)).toMatchObject({ status: "completed", discardReason: "result_unwritable", resultMessageId: null });
    expect((await history(channel.id)).map((message) => message.text)).toEqual(["Work"]);
  });

  test("a reopened channel lists its open tasks, oldest first, and no other owner or channel sees them", async () => {
    const { handlers } = await emulated([answer("First done.")]);
    const { channel, bots: [writer, reviewer] } = await channelWith("Writer", "Reviewer");
    const { channel: other, bots: [elsewhere] } = await channelWith("Elsewhere");
    const first = await dispatch(handlers, await assign(channel.id, { recipientBotId: writer!.id, text: "First", operationId: "a" }));
    const dropped = await assign(channel.id, { recipientBotId: reviewer!.id, text: "Dropped", operationId: "b" });
    const queued = await assign(channel.id, { recipientBotId: writer!.id, text: "Queued", operationId: "c" });
    await assign(other.id, { recipientBotId: elsewhere!.id, text: "Other channel", operationId: "a" });
    expect(await removeChannelMember(handle.db, { userId, channelId: channel.id, botId: reviewer!.id })).toBeTruthy();
    expect(await dispatch(handlers, dropped)).toMatchObject({ status: "discarded" });

    const open = async (actor = userId, channelId = channel.id) => call("GET", `/api/channels/${channelId}/tasks?state=open`, undefined, actor);
    const listed = async () => ChannelTaskListSchema.parse(await (await open()).json());
    // A page that lost every task id finds the work in flight, with each request as the history shows it.
    expect(await listed()).toEqual({ more: false, tasks: [first, await readTask(queued)] });
    expect((await listed()).tasks.map((task) => [task.status, task.request.text, task.request.author.kind])).toEqual([
      ["admitted", "First", "person"], ["queued", "Queued", "person"],
    ]);
    // A reopened group counts a running reply from the host's run start; queued work has no run yet.
    const [firstRun] = await handle.db.select({ createdAt: runs.createdAt }).from(runs).where(eq(runs.id, first.runId!));
    expect((await listed()).tasks.map((task) => task.runStartedAt)).toEqual([firstRun!.createdAt.toISOString(), undefined]);

    await runOnce(handlers, first.executionThreadId!, first.runId!);
    const done = await postResult(handlers, first, first.runId!);
    expect((await listed()).tasks.map((task) => task.id)).toEqual([queued.id]);
    // A finished task leaves the listing; its request and result stay in the history.
    expect((await history(channel.id)).filter((message) => [first.request.id, done.resultMessageId].includes(message.id)).map((message) => message.author.kind)).toEqual(["person", "bot"]);

    for (const query of ["", "?state=all", "?state=open&limit=5"]) {
      expect((await call("GET", `/api/channels/${channel.id}/tasks${query}`)).status).toBe(400);
    }
    const stranger = await seedActor(handle.db);
    strangers.push(stranger);
    for (const response of [await open(stranger), await open(userId, crypto.randomUUID()), await open(userId, "not-a-channel")]) {
      expect([response.status, await response.json()]).toEqual([404, { error: "not_found" }]);
    }
    const theirs = ChannelRecordSchema.parse(await (await call("POST", "/api/channels", { name: "Theirs" }, stranger)).json());
    expect(await (await open(stranger, theirs.id)).json()).toEqual({ tasks: [], more: false });
    expect((await open(stranger, other.id)).status).toBe(404);
  });
});

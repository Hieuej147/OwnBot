import { and, eq } from "drizzle-orm";
import { migrate } from "drizzle-orm/postgres-js/migrator";
import { afterAll, afterEach, beforeAll, beforeEach, describe, expect, onTestFinished, test, vi } from "vitest";
import {
  backgroundJobKey, CHANNEL_ASSIGNMENT_LIMIT, CHANNEL_MEMORY_LIMIT, CHANNEL_PARALLEL_LIMIT, CHANNEL_REPLY_LIMIT, ChannelHistorySchema, ChannelMemoryListSchema, ChannelMemorySchema, ChannelRecordSchema, ChannelTaskSchema, mentionTag, SendChannelMessageResultSchema,
  type BackgroundJob, type ChannelTask, type Attachment,
} from "@ownbot/contracts";
import { artifacts, loadExecutionIntent, removeChannelMember, replyAttachmentOperationKey, offerDueSchedule, scheduleFires, schedules, channels, listChannelMessages, saveChannelSummary, addChannelMember, archiveBot, assignChannelSubtask, assignChannelTask, channelSends, channelTasks, createBot, createChannel, handoffToChannel, listChannelsForBot, listChannelMemories, forgetChannelMemory, saveChannelMemory, postChannelResult, replyInChannel, transferChannelTask, cancelOwnedChannelWork, createDb, deleteUsersByIds, getRunForThreadUser, jobOutbox, lockChannel, users, runs, writeChannelMessage, type DatabaseHandle } from "@ownbot/db";
import { createScratchDatabase, migrationsFolder, type ScratchDatabase } from "@ownbot/db/migration-test-db";
import { RunRegistry } from "@ownbot/runner/executor/run-registry.ts";
import { framesOf } from "@ownbot/runner/executor/internal-runtime.ts";
import { CHANNEL_DATA_MARKER, createChannelService } from "@ownbot/runner/services/channels.ts";
import { readChannelToolHistory } from "@ownbot/runner/services/channel-history.ts";
import { createChannelTool, updateChannelTool } from "@ownbot/runner/tools/builtin/channel-settings.ts";
import { createScheduleService } from "@ownbot/runner/services/schedules.ts";
import { nextRoutineRun } from "@ownbot/runner/services/schedule-timing.ts";
import { channelResult, createChannelFetchFile, sendToChannel } from "@ownbot/runner/tools/builtin/channel.ts";
/** The group data of a member's turn input: the JSON line after its marker. */
const packetData = (turn: string) => JSON.parse(turn.slice(turn.indexOf(CHANNEL_DATA_MARKER) + CHANNEL_DATA_MARKER.length + 1).split("\n")[0]!);
import { createRunWorker } from "@ownbot/runner/services/run-worker.ts";
import { createApp } from "@ownbot/server";
import { asUser, seedActor } from "./harness.ts";
import { scriptTurns, type ScriptedStep } from "../fixtures/scripted-turns.ts";

type SentMessage = { role: string; content: string | { type: string; text: string }[] };
const textOf = (message: SentMessage) => typeof message.content === "string" ? message.content : message.content.map((part) => part.text).join("");

describe.skipIf(process.env.VERIFY_DATABASE !== "1")("TeamBot: one composer, routing, subtasks and channel lifecycle", () => {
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
    try { await deleteUsersByIds(handle.db, [userId, ...strangers]); }
    finally { await handle.close(); }
  });

  const call = (method: string, path: string, body?: unknown, actor = userId) => app.request(path, {
    method, headers: { ...asUser(actor), "content-type": "application/json" }, ...(body === undefined ? {} : { body: JSON.stringify(body) }),
  });
  async function channelWith(...names: string[]) {
    const channel = ChannelRecordSchema.parse(await (await call("POST", "/api/channels", { name: "Team" })).json());
    const bots = [];
    for (const name of names) {
      const bot = await createBot(handle.db, { userId, name, description: `${name} work` });
      expect((await call("PUT", `/api/channels/${channel.id}/members/${bot.id}`)).status).toBe(200);
      bots.push(bot);
    }
    return { channel, bots };
  }
  let ops = 0;
  async function send(channelId: string, text: string, options: { replyToMessageId?: string; operationId?: string; status?: number } = {}) {
    const response = await call("POST", `/api/channels/${channelId}/send`, { text, operationId: options.operationId ?? `op-${++ops}`, ...(options.replyToMessageId ? { replyToMessageId: options.replyToMessageId } : {}) });
    expect(response.status).toBe(options.status ?? 201);
    return SendChannelMessageResultSchema.parse(await response.json());
  }
  const history = async (channelId: string) => ChannelHistorySchema.parse(await (await call("GET", `/api/channels/${channelId}/messages`)).json()).messages;
  const readTask = async (task: ChannelTask) => ChannelTaskSchema.parse(await (await call("GET", `/api/channels/${task.channelId}/tasks/${task.id}`)).json());
  const taskById = async (channelId: string, id: string) => ChannelTaskSchema.parse(await (await call("GET", `/api/channels/${channelId}/tasks/${id}`)).json());
  const tasksOf = async () => handle.db.select().from(channelTasks).where(eq(channelTasks.userId, userId));
  async function requireJob(input: BackgroundJob) {
    const [row] = await handle.db.select().from(jobOutbox).where(and(eq(jobOutbox.userId, input.payload.userId), eq(jobOutbox.key, backgroundJobKey(input))));
    if (!row) throw new Error(`Expected a durable ${input.name} job`);
    return { userId: row.userId, key: row.key, revision: row.revision };
  }
  async function emulated(steps: ScriptedStep[]) {
    const emulator = scriptTurns(steps);
    onTestFinished(() => emulator.stop());
    const runtime = framesOf(emulator.runtime({ model: "emulator", }));
    const handlers = createRunWorker({ db: handle.db, runtime, runs: new RunRegistry({ db: handle.db }), host: { async start() {}, async stop() {}, completion: Promise.resolve() } }).handlers;
    return { emulator, handlers };
  }
  type Handlers = Awaited<ReturnType<typeof emulated>>["handlers"];
  const answer = (text: string): ScriptedStep => ({ response: { kind: "stream", chunks: [text] } });
  async function dispatch(handlers: Handlers, task: Pick<ChannelTask, "id" | "channelId">) {
    await handlers["channel.task"]({ userId, taskId: task.id }, await requireJob({ name: "channel.task", payload: { userId, taskId: task.id } }));
    return taskById(task.channelId, task.id);
  }
  async function finish(handlers: Handlers, admitted: ChannelTask) {
    expect(admitted.status).toBe("admitted");
    const run = { userId, threadId: admitted.executionThreadId!, runId: admitted.runId! };
    await handlers["run.continue"](run, await requireJob({ name: "run.continue", payload: run }));
    const result = { userId, taskId: admitted.id, runId: admitted.runId! };
    await handlers["channel.result"](result, await requireJob({ name: "channel.result", payload: result }));
    return readTask(admitted);
  }
  /** Dispatches, runs and posts one task through the real worker handlers. */
  async function complete(handlers: Handlers, task: ChannelTask) {
    return finish(handlers, await dispatch(handlers, task));
  }
  const assignPart = (from: ChannelTask, recipientBotId: string, options: { sourceMessageIds?: string[]; dependsOn?: string[]; operationId?: string; resources?: string[] } = {}) => assignChannelSubtask(handle.db, {
    userId, fromTaskId: from.id, fromRunId: from.runId!, recipientBotId, text: "Do this part", expectedResult: "The result",
    sourceMessageIds: options.sourceMessageIds ?? [from.request.id], operationId: options.operationId ?? `part-${++ops}`,
    ...(options.dependsOn ? { dependsOn: options.dependsOn } : {}),
    ...(options.resources ? { resources: options.resources } : {}),
  });
  async function givePart(...args: Parameters<typeof assignPart>) {
    const result = await assignPart(...args);
    if (result.status !== "created") throw new Error(`Expected to give a part, got ${result.status}`);
    return taskById(result.task.channelId, result.task.id);
  }
  async function route(handlers: Handlers, messageId: string) {
    const [row] = await handle.db.select().from(channelSends).where(eq(channelSends.messageId, messageId));
    const payload = { userId, sendId: row!.id };
    await handlers["channel.route"](payload, await requireJob({ name: "channel.route", payload }));
  }

  test("one message asks every addressed bot at once; a retry makes nothing new and other content conflicts", async () => {
    const { channel, bots: [writer, reviewer, idle] } = await channelWith("Writer", "Code Reviewer", "Idle");
    const text = `${mentionTag("Writer", writer!.id)} ${mentionTag("Code Reviewer", reviewer!.id)}, what do you think?`;
    const first = await send(channel.id, text, { operationId: "multi-1" });
    expect(first.message).toMatchObject({ routing: "addressed", text });
    expect(first.tasks.map((task) => task.recipientBotId)).toEqual([writer!.id, reviewer!.id]);
    expect(new Set(first.tasks.map((task) => task.request.id))).toEqual(new Set([first.message.id]));
    // A retry of the same operation returns the same message and tasks; no row or job is added.
    const again = await send(channel.id, text, { operationId: "multi-1", status: 200 });
    expect(again.tasks.map((task) => task.id)).toEqual(first.tasks.map((task) => task.id));
    expect(await tasksOf()).toHaveLength(2);
    expect(await history(channel.id)).toHaveLength(1);
    expect((await call("POST", `/api/channels/${channel.id}/send`, { text: "other", operationId: "multi-1" })).status).toBe(409);
    // The history shows each bot's task under the message, after a reload too.
    expect((await history(channel.id))[0]!.tasks.map((task) => task.recipientBotId)).toEqual([writer!.id, reviewer!.id]);

    // Typed names at the start address their bots; the longest name wins.
    const typed = await send(channel.id, "@code reviewer and @Writer: check this");
    expect(typed.tasks.map((task) => task.recipientBotId).sort()).toEqual([writer!.id, reviewer!.id].sort());
    // @everyone asks every member that can take work; an archived member is left out.
    await archiveBot(handle.db, { userId, botId: idle!.id });
    const everyone = await send(channel.id, "@everyone ideas for the launch?");
    expect(everyone.tasks.map((task) => task.recipientBotId)).toEqual([writer!.id, reviewer!.id]);
    // A mention after the first word is only a reference: with no lead, nobody can route it.
    const unrouted = await call("POST", `/api/channels/${channel.id}/send`, { text: `Thanks ${mentionTag("Writer", writer!.id)} for the draft`, operationId: "no-lead" });
    expect(unrouted.status).toBe(409);
    expect(await unrouted.json()).toEqual({ error: "lead_required" });
    // The person's identity is the server's: an author in the body is refused.
    expect((await call("POST", `/api/channels/${channel.id}/send`, { text: "x", operationId: "fake", author: { kind: "bot", botId: writer!.id } })).status).toBe(400);
  });

  test("answers reply to their request; a reply or a follow-up reaches the right bot; one member answers alone", async () => {
    const { channel, bots: [writer, reviewer] } = await channelWith("Writer", "Reviewer");
    const { emulator, handlers } = await emulated([answer("Writer draft."), answer("Reviewer notes."), answer("Writer again."), answer("Reviewer resumed.")]);
    const asked = await send(channel.id, `${mentionTag("Writer", writer!.id)} ${mentionTag("Reviewer", reviewer!.id)} start`);
    const [writing, reviewing] = asked.tasks;
    const written = await complete(handlers, writing!);
    // The execution chat knows the group it works for; another user, or a thread that is not one, gets null.
    expect(await (await call("GET", `/api/channels/execution-threads/${written.executionThreadId}`)).json()).toEqual({ channelId: channel.id, channelName: "Team", botId: writer!.id });
    const stranger = await seedActor(handle.db); strangers.push(stranger);
    expect(await (await call("GET", `/api/channels/execution-threads/${written.executionThreadId}`, undefined, stranger)).json()).toBeNull();
    expect(await (await call("GET", `/api/channels/execution-threads/${crypto.randomUUID()}`)).json()).toBeNull();
    expect(await (await call("GET", "/api/channels/execution-threads/not-a-uuid")).json()).toBeNull();
    // Each member is told who else answers the same request, not what they said.
    const packet = packetData((emulator.requests[0]!.body as { messages: SentMessage[] }).messages.filter((message) => message.role === "user").at(-1)!.content as string);
    expect(packet.otherMembersAnsweringThisRequest).toEqual(["Reviewer"]);
    await complete(handlers, reviewing!);
    const rows = await history(channel.id);
    expect(rows.find((row) => row.id === written.resultMessageId)).toMatchObject({ replyToMessageId: asked.message.id, author: { kind: "bot", botId: writer!.id } });
    expect(rows[0]!.tasks.map((task) => task.status)).toEqual(["completed", "completed"]);

    // A reply to the writer's answer asks the writer only.
    const reply = await send(channel.id, "Shorter please", { replyToMessageId: written.resultMessageId! });
    expect(reply).toMatchObject({ message: { routing: "reply", replyToMessageId: written.resultMessageId }, tasks: [{ recipientBotId: writer!.id }] });
    await complete(handlers, reply.tasks[0]!);
    // A reply to a message of another channel is refused.
    const other = await channelWith("Other");
    expect((await call("POST", `/api/channels/${other.channel.id}/send`, { text: "x", operationId: "cross", replyToMessageId: asked.message.id })).status).toBe(409);

    // Stop a queued task, then "continue" starts that bot's work again.
    const queued = await send(channel.id, `${mentionTag("Reviewer", reviewer!.id)} look again`);
    expect((await call("POST", `/api/channels/${channel.id}/tasks/${queued.tasks[0]!.id}/stop`)).status).toBe(200);
    expect(await readTask(queued.tasks[0]!)).toMatchObject({ status: "discarded", discardReason: "stopped" });
    const resumed = await send(channel.id, "continue");
    expect(resumed).toMatchObject({ message: { routing: "follow_up" }, tasks: [{ recipientBotId: reviewer!.id }] });
    expect((await call("POST", `/api/channels/${channel.id}/tasks/${queued.tasks[0]!.id}/stop`)).status).toBe(409);

    // A group with one member that can work: a plain message goes to it, with no model call for routing.
    const solo = await channelWith("Solo");
    expect(await send(solo.channel.id, "Hello there")).toMatchObject({ message: { routing: "only_member" }, tasks: [{ recipientBotId: solo.bots[0]!.id }] });
  });

  test("stopped work waits for the person: Continue reruns the same task, Reassign gives it to another member, Cancel drops it", async () => {
    const { channel, bots: [writer, reviewer] } = await channelWith("Writer", "Reviewer");
    const { handlers } = await emulated([answer("Writer resumed."), answer("Reviewer took over.")]);
    const stopped = async () => (await (await call("GET", `/api/channels/${channel.id}/tasks?state=stopped`)).json() as { tasks: ChannelTask[] }).tasks.map((task) => task.id);
    const stop = async (task: ChannelTask) => expect((await call("POST", `/api/channels/${channel.id}/tasks/${task.id}/stop`)).status).toBe(200);
    const resume = (task: ChannelTask, recipientBotId: string | null, actor = userId) => call("POST", `/api/channels/${channel.id}/tasks/${task.id}/resume`, { recipientBotId }, actor);

    // Continue: the same task, the same bot, its answer replies to the same request.
    const first = await send(channel.id, `${mentionTag("Writer", writer!.id)} draft it`);
    const drafting = first.tasks[0]!;
    expect(await stopped()).toEqual([]);
    await stop(drafting);
    expect(await stopped()).toEqual([drafting.id]);
    const stranger = await seedActor(handle.db); strangers.push(stranger);
    expect((await resume(drafting, null, stranger)).status).toBe(404);
    const continued = ChannelTaskSchema.parse(await (await resume(drafting, null)).json());
    expect(continued).toMatchObject({ id: drafting.id, status: "queued", recipientBotId: writer!.id, discardReason: null });
    expect(await stopped()).toEqual([]);
    // Pressed twice: one run.
    expect((await resume(drafting, null)).status).toBe(409);
    const done = await complete(handlers, drafting);
    expect(done.status).toBe("completed");
    expect((await history(channel.id)).find((row) => row.id === done.resultMessageId)).toMatchObject({ replyToMessageId: first.message.id, author: { kind: "bot", botId: writer!.id } });

    // Reassign: the task goes to another member; not to a bot the same send already asked.
    const both = await send(channel.id, `${mentionTag("Writer", writer!.id)} ${mentionTag("Reviewer", reviewer!.id)} check`);
    // One stop per bot: the reviewer's own task would otherwise run first, before a task given to it later.
    await stop(both.tasks[0]!);
    await stop(both.tasks[1]!);
    expect((await resume(both.tasks[0]!, reviewer!.id)).status).toBe(409);
    expect((await resume(both.tasks[0]!, crypto.randomUUID())).status).toBe(409);
    const alone = await send(channel.id, `${mentionTag("Writer", writer!.id)} polish`);
    await stop(alone.tasks[0]!);
    expect(ChannelTaskSchema.parse(await (await resume(alone.tasks[0]!, reviewer!.id)).json())).toMatchObject({ recipientBotId: reviewer!.id, status: "queued" });
    const taken = await complete(handlers, alone.tasks[0]!);
    expect((await history(channel.id)).find((row) => row.id === taken.resultMessageId)).toMatchObject({ author: { kind: "bot", botId: reviewer!.id } });

    // Cancel: it keeps how it ended and leaves the list; once.
    expect(await stopped()).toEqual([both.tasks[0]!.id, both.tasks[1]!.id]);
    expect((await call("POST", `/api/channels/${channel.id}/tasks/${both.tasks[0]!.id}/cancel`)).status).toBe(200);
    expect(await readTask(both.tasks[0]!)).toMatchObject({ status: "discarded", discardReason: "stopped" });
    expect(await stopped()).toEqual([both.tasks[1]!.id]);
    expect((await call("POST", `/api/channels/${channel.id}/tasks/${both.tasks[1]!.id}/cancel`)).status).toBe(200);
    expect(await stopped()).toEqual([]);
    expect((await call("POST", `/api/channels/${channel.id}/tasks/${both.tasks[0]!.id}/cancel`)).status).toBe(409);

    // "continue" typed in the group deals with the stopped work too; an archived group has none waiting.
    const again = await send(channel.id, `${mentionTag("Reviewer", reviewer!.id)} once more`);
    await stop(again.tasks[0]!);
    expect(await send(channel.id, "continue")).toMatchObject({ message: { routing: "follow_up" }, tasks: [{ recipientBotId: reviewer!.id }] });
    expect(await stopped()).toEqual([]);
    const last = await send(channel.id, `${mentionTag("Writer", writer!.id)} last`);
    await stop(last.tasks[0]!);
    expect((await call("PATCH", `/api/channels/${channel.id}`, { archived: true })).status).toBe(200);
    expect(await stopped()).toEqual([]);
    expect((await resume(last.tasks[0]!, null)).status).toBe(409);
  });

  test("a run a person stops posts nothing in the group: the task shows Stopped and waits with Continue", async () => {
    const { channel, bots: [writer] } = await channelWith("Writer", "Reviewer");
    const { handlers } = await emulated([answer("Too late.")]);
    const asked = await send(channel.id, `${mentionTag("Writer", writer!.id)} long work`);
    const task = asked.tasks[0]!;
    await handlers["channel.task"]({ userId, taskId: task.id }, await requireJob({ name: "channel.task", payload: { userId, taskId: task.id } }));
    const admitted = await readTask(task);
    expect((await call("POST", `/api/channels/${channel.id}/tasks/${task.id}/stop`)).status).toBe(200);
    const run = { userId, threadId: admitted.executionThreadId!, runId: admitted.runId! };
    await handlers["run.continue"](run, await requireJob({ name: "run.continue", payload: run }));
    const result = { userId, taskId: task.id, runId: admitted.runId! };
    await handlers["channel.result"](result, await requireJob({ name: "channel.result", payload: result }));
    expect(await readTask(task)).toMatchObject({ status: "cancelled", discardReason: null, resultMessageId: null });
    expect((await history(channel.id)).filter((row) => row.author.kind === "bot")).toEqual([]);
    expect((await (await call("GET", `/api/channels/${channel.id}/tasks?state=stopped`)).json() as { tasks: ChannelTask[] }).tasks.map((row) => row.id)).toEqual([task.id]);
  });

  test("a subtask a person stops does not wake its giver; the giver continues only after the subtask is resumed and ends", async () => {
    const { channel, bots: [writer, reviewer] } = await channelWith("Writer", "Reviewer");
    const { handlers } = await emulated([answer("Asked the reviewer."), answer("Too late."), answer("Reviewed."), answer("Shipped.")]);
    const asked = await send(channel.id, `${mentionTag("Writer", writer!.id)} write and get it reviewed`);
    const parent = await dispatch(handlers, asked.tasks[0]!);
    const part = await givePart(parent, reviewer!.id);
    await finish(handlers, parent);
    const running = await dispatch(handlers, part);
    // Stop on the root stops the running subtask under it.
    expect((await call("POST", `/api/channels/${channel.id}/tasks/${parent.id}/stop`)).status).toBe(200);
    await finish(handlers, running);
    expect(await readTask(part)).toMatchObject({ status: "cancelled" });
    expect((await tasksOf()).filter((row) => row.kind === "continuation")).toEqual([]);

    // Continue on the stopped subtask: once it ends, the giver continues once.
    expect((await call("POST", `/api/channels/${channel.id}/tasks/${part.id}/resume`, { recipientBotId: null })).status).toBe(200);
    expect((await complete(handlers, part)).status).toBe("completed");
    expect((await tasksOf()).filter((row) => row.kind === "continuation")).toMatchObject([{ parentTaskId: parent.id, recipientBotId: writer!.id }]);
  });

  test("the lead routes a message that names nobody, with no tools, and its choice shows as activity", async () => {
    const { channel, bots: [lead, writer, reviewer] } = await channelWith("Lead", "Writer", "Reviewer");
    expect((await call("PATCH", `/api/channels/${channel.id}`, { leadBotId: crypto.randomUUID() })).status).toBe(409);
    const stranger = await seedActor(handle.db); strangers.push(stranger);
    expect((await call("PATCH", `/api/channels/${channel.id}`, { leadBotId: lead!.id }, stranger)).status).toBe(404);
    expect(ChannelRecordSchema.parse(await (await call("PATCH", `/api/channels/${channel.id}`, { leadBotId: lead!.id, instructions: "Ship the launch post." })).json()))
      .toMatchObject({ leadBotId: lead!.id, instructions: "Ship the launch post." });
    const { emulator, handlers } = await emulated([
      answer(`Sure: {"route":"members","botIds":["${reviewer!.id}","${crypto.randomUUID()}"]}`),
      answer("not json at all"),
      answer('{"route":"idle"}'),
    ]);

    const asked = await send(channel.id, "Can someone review the copy?");
    expect(asked).toMatchObject({ message: { routing: "lead_pending" }, tasks: [] });
    await route(handlers, asked.message.id);
    const routingCall = (emulator.requests[0]!.body as { messages: SentMessage[]; tools?: unknown[] });
    expect(routingCall.tools ?? []).toEqual([]);
    expect(textOf(routingCall.messages[0]!)).toContain("Your only job is to select recipients.");
    expect(JSON.parse(textOf(routingCall.messages[1]!))).toMatchObject({ lead: lead!.id, newMessage: "Can someone review the copy?", group: { instructions: "Ship the launch post." } });
    let rows = await history(channel.id);
    expect(rows[0]).toMatchObject({ routing: "lead", tasks: [{ recipientBotId: reviewer!.id }] });
    expect(rows[1]).toMatchObject({ kind: "activity", author: { kind: "bot", botId: lead!.id }, text: "Asked Reviewer to answer.", replyToMessageId: asked.message.id });

    // An answer that cannot be read goes to the lead, with no activity row.
    const unclear = await send(channel.id, "hmm");
    await route(handlers, unclear.message.id);
    rows = await history(channel.id);
    expect(rows.find((row) => row.id === unclear.message.id)).toMatchObject({ routing: "lead", tasks: [{ recipientBotId: lead!.id }] });
    expect(rows.filter((row) => row.kind === "activity")).toHaveLength(1);
    // Idle: a note.
    const thanks = await send(channel.id, "thanks all");
    await route(handlers, thanks.message.id);
    expect((await history(channel.id)).find((row) => row.id === thanks.message.id)).toMatchObject({ routing: "note", tasks: [] });
    // The activity row is not context: the reviewer's packet leaves it out.
    const { emulator: second, handlers: run } = await emulated([answer("Reviewed.")]);
    await complete(run, await taskById(channel.id, (await history(channel.id))[0]!.tasks[0]!.id));
    const packet = packetData((second.requests[0]!.body as { messages: SentMessage[] }).messages.filter((message) => message.role === "user").at(-1)!.content as string);
    expect(JSON.stringify(packet)).not.toContain("Asked Reviewer to answer.");

    // Removing the lead clears it; a message that names nobody is then refused until a lead is set.
    expect((await call("DELETE", `/api/channels/${channel.id}/members/${lead!.id}`)).status).toBe(204);
    expect(ChannelRecordSchema.parse(await (await call("GET", `/api/channels/${channel.id}`)).json()).leadBotId).toBeNull();
    const unrouted = await call("POST", `/api/channels/${channel.id}/send`, { text: "anyone?", operationId: "no-lead" });
    expect(unrouted.status).toBe(409);
    expect(await unrouted.json()).toEqual({ error: "lead_required" });
    expect(writer).toBeDefined();
  });

  test("a member gives part of its task to another; the giver continues once every subtask ended", async () => {
    // The product default (always_allow) offers the channel tools; the test env pins rules.
    vi.stubEnv("TOOL_POLICY_MODE", "always_allow");
    onTestFinished(() => { vi.unstubAllEnvs(); });
    const { channel, bots: [writer, reviewer] } = await channelWith("Writer", "Reviewer");
    const asked = await send(channel.id, `${mentionTag("Writer", writer!.id)} write and get it reviewed`);
    const source = await createChannelService(handle.db).postNote({ kind: "person", userId }, channel.id, "Review criteria");
    const { emulator, handlers } = await emulated([
      { response: { kind: "tool-calls", calls: [{ id: "assign-1", name: "channel_assign", arguments: JSON.stringify({ recipientAgentId: reviewer!.id, task: "please review", expectedResult: "review notes", sourceMessageIds: [source.id, asked.message.id], resources: ["browser", "workspace:/workspace/draft/../review/", "browser"] }) }] } },
      answer("Asked the reviewer."), answer("Looks good."), answer("Final: shipped."),
    ]);
    const task = asked.tasks[0]!;
    await handlers["channel.task"]({ userId, taskId: task.id }, await requireJob({ name: "channel.task", payload: { userId, taskId: task.id } }));
    const running = await readTask(task);
    const service = createChannelService(handle.db);
    const from = { userId, fromTaskId: task.id, fromRunId: running.runId!, expectedResult: "Review", sourceMessageIds: [asked.message.id] };
    expect(await service.assignSubtask({ ...from, recipientBotId: writer!.id, text: "me", operationId: "call-self" })).toEqual({ status: "self" });
    expect(await service.assignSubtask({ ...from, fromRunId: crypto.randomUUID(), recipientBotId: reviewer!.id, text: "x", operationId: "call-x" })).toEqual({ status: "not_running" });
    // The writer's model calls channel_assign in its own run; the server takes the member and task from the run.
    const run = { userId, threadId: running.executionThreadId!, runId: running.runId! };
    await handlers["run.continue"](run, await requireJob({ name: "run.continue", payload: run }));
    const offered = ((emulator.requests[0]!.body as { tools?: { function: { name: string } }[] }).tools ?? []).map((tool) => tool.function.name);
    expect(offered).toEqual(expect.arrayContaining(["channel_assign", "channel_history"]));
    const given = (await tasksOf()).find((row) => row.kind === "subtask");
    expect(given).toMatchObject({ parentTaskId: task.id, requestedByBotId: writer!.id, recipientBotId: reviewer!.id, resources: ["browser", "workspace:/workspace/review"] });
    const rows = await history(channel.id);
    expect(rows.find((row) => row.id === given!.requestMessageId)).toMatchObject({ author: { kind: "bot", botId: writer!.id }, text: `${mentionTag("Reviewer", reviewer!.id)} please review\n\nExpected result: review notes`, replyToMessageId: source.id });

    // The writer's own turn ended; the reviewer answers; then the writer continues once.
    await handlers["channel.result"]({ userId, taskId: task.id, runId: running.runId! }, await requireJob({ name: "channel.result", payload: { userId, taskId: task.id, runId: running.runId! } }));
    const reviewed = await complete(handlers, await taskById(channel.id, given!.id));
    const reviewTurn = (emulator.requests[2]!.body as { messages: SentMessage[] }).messages.filter((message) => message.role === "user").at(-1)!;
    expect(packetData(textOf(reviewTurn)).task.resources).toEqual(["browser", "workspace:/workspace/review"]);
    const continuation = (await tasksOf()).find((row) => row.kind === "continuation");
    expect(continuation).toMatchObject({ recipientBotId: writer!.id, parentTaskId: task.id, requestedByBotId: reviewer!.id, requestMessageId: reviewed.resultMessageId });
    const finished = await complete(handlers, await taskById(channel.id, continuation!.id));
    expect(finished.status).toBe("completed");
  });

  test("channel_result posts a part's result once; the turn's last text is not posted again and the giver continues with it", async () => {
    vi.stubEnv("TOOL_POLICY_MODE", "always_allow");
    onTestFinished(() => { vi.unstubAllEnvs(); });
    const { channel, bots: [writer, reviewer] } = await channelWith("Writer", "Reviewer");
    const { handlers } = await emulated([
      answer("Asked the reviewer."),
      { response: { kind: "tool-calls", calls: [{ id: "result-1", name: "channel_result", arguments: JSON.stringify({ text: "Review: ship it." }) }] } },
      answer("Done, the result is above."),
    ]);
    const asked = await send(channel.id, `${mentionTag("Writer", writer!.id)} write and get it reviewed`);
    const parent = await dispatch(handlers, asked.tasks[0]!);
    const part = await givePart(parent, reviewer!.id);
    // The giver cannot post its own result while the part is open: it continues with the answer.
    expect(await postChannelResult(handle.db, { userId, taskId: parent.id, runId: parent.runId!, text: "Too early" }))
      .toEqual({ status: "waiting", kind: "subtask", recipientBotId: reviewer!.id });
    await finish(handlers, parent);

    const reviewed = await complete(handlers, part);
    expect(reviewed).toMatchObject({ status: "completed", discardReason: null });
    const bots = (await history(channel.id)).filter((row) => row.author.kind === "bot" && row.author.botId === reviewer!.id);
    expect(bots.map((row) => row.text)).toEqual(["Review: ship it."]);
    expect(bots[0]).toMatchObject({ id: reviewed.resultMessageId, replyToMessageId: part.request.id });
    const continuation = (await tasksOf()).find((row) => row.kind === "continuation");
    expect(continuation).toMatchObject({ parentTaskId: parent.id, requestMessageId: reviewed.resultMessageId });
    // Once only: the task is no longer running, so another call is refused.
    expect(await postChannelResult(handle.db, { userId, taskId: part.id, runId: reviewed.runId!, text: "Again" })).toEqual({ status: "not_running" });
  });

  test("a continuation receives earlier part files and a replay preserves the published attachments", async () => {
    const { channel, bots: [lead, first, second] } = await channelWith("Lead", "First", "Second");
    const { handlers } = await emulated([answer("Delegated."), answer("First done."), answer("Second done.")]);
    const sent = await send(channel.id, `${mentionTag("Lead", lead!.id)} combine the parts`);
    const parent = await dispatch(handlers, sent.tasks[0]!);
    const earlier = await givePart(parent, first!.id);
    const later = await givePart(parent, second!.id);
    await finish(handlers, parent);
    const admitted = await dispatch(handlers, earlier);
    const scope = { userId, threadId: admitted.executionThreadId!, runId: admitted.runId! };
    const makeFile = async (name: string, operationKey: string): Promise<Attachment> => {
      const id = crypto.randomUUID();
      await handle.db.insert(artifacts).values({
        id, familyId: id, version: 1, userId, botId: first!.id, name, sizeBytes: 3, mediaType: "text/plain",
        sha256: "a".repeat(64), storageKey: id, operationKey, sourceThreadId: scope.threadId, sourceRunId: scope.runId,
      });
      return { artifactId: id, name, sizeBytes: 3, mediaType: "text/plain" };
    };
    const attached = await makeFile("attached.txt", replyAttachmentOperationKey(crypto.randomUUID(), 0));
    const requested = await makeFile("part.txt", "result-path");
    const input = { userId, taskId: admitted.id, runId: scope.runId, text: "Result with files", attachments: [requested] };
    const posted = await postChannelResult(handle.db, input);
    expect(posted).toMatchObject({ status: "posted" });
    if (posted.status !== "posted") throw new Error("Expected a posted result");
    // The message committed, but the worker has yet to record the tool effect.
    expect(await channelResult.recoverCommitted!({ ...scope, db: handle.db } as never, {} as never))
      .toMatchObject({ messageId: posted.messageId });
    expect(await postChannelResult(handle.db, input)).toEqual({ status: "replayed", messageId: posted.messageId });
    const member = { kind: "bot" as const, userId, botId: lead!.id };
    expect(await readChannelToolHistory(handle.db, member, channel.id, { messageId: posted.messageId }))
      .toMatchObject({ message: { attachments: [attached, requested] } });
    const fetchFile = createChannelFetchFile({ maxBytes: 10 });
    const context = { ...scope, db: handle.db, botId: first!.id };
    await expect(fetchFile.execute({ messageId: posted.messageId, artifactId: crypto.randomUUID() }, {} as never, context as never))
      .rejects.toThrow("The requested group file is unavailable.");
    const stranger = await seedActor(handle.db);
    strangers.push(stranger);
    const privateGroup = await createChannel(handle.db, { userId: stranger, name: "Private" });
    const foreign = await createChannelService(handle.db).postNote({ kind: "person", userId: stranger }, privateGroup.id, "Private message");
    for (const messageId of [crypto.randomUUID(), foreign.id]) {
      await expect(fetchFile.execute({ messageId, artifactId: attached.artifactId }, {} as never, context as never))
        .rejects.toThrow("The requested group file is unavailable.");
    }
    await finish(handlers, admitted);
    await complete(handlers, later);
    const continuation = (await tasksOf()).find((task) => task.kind === "continuation")!;
    const resume = await dispatch(handlers, await taskById(channel.id, continuation.id));
    const intent = await loadExecutionIntent(handle.db, { userId, threadId: resume.executionThreadId!, runId: resume.runId! });
    expect(intent?.userMessages[0]?.attachments).toEqual([attached, requested]);
    expect((await history(channel.id)).filter((message) => message.id === posted.messageId)).toMatchObject([{ attachments: [attached, requested] }]);

    await removeChannelMember(handle.db, { userId, channelId: channel.id, botId: first!.id });
    expect(await readChannelToolHistory(handle.db, { ...member, botId: first!.id }, channel.id, { messageId: posted.messageId }))
      .toBeUndefined();
  });

  test("channel_reply asks another member in one turn; the member answers the reply and the asker continues; two replies per request", async () => {
    vi.stubEnv("TOOL_POLICY_MODE", "always_allow");
    onTestFinished(() => { vi.unstubAllEnvs(); });
    const { channel, bots: [writer, reviewer] } = await channelWith("Writer", "Reviewer");
    const steps = [answer("Draft: launch on Monday."), answer("(the reply call)"), answer("Asked the reviewer."), answer("The 3rd.")];
    const { handlers } = await emulated(steps);
    const drafted = await complete(handlers, (await send(channel.id, `${mentionTag("Reviewer", reviewer!.id)} draft it`)).tasks[0]!);
    // The scripted call names the draft only once it exists.
    steps[1] = { response: { kind: "tool-calls", calls: [{ id: "reply-1", name: "channel_reply", arguments: JSON.stringify({ messageId: drafted.resultMessageId, text: "Which Monday?" }) }] } };
    const asked = await send(channel.id, `${mentionTag("Writer", writer!.id)} polish the draft`);
    const writing = await complete(handlers, asked.tasks[0]!);
    expect(writing.status).toBe("completed");

    const reply = (await tasksOf()).find((row) => row.kind === "reply")!;
    expect(reply).toMatchObject({ recipientBotId: reviewer!.id, parentTaskId: writing.id, requestedByBotId: writer!.id, status: "queued" });
    expect((await history(channel.id)).find((row) => row.id === reply.requestMessageId))
      .toMatchObject({ author: { kind: "bot", botId: writer!.id }, text: "Which Monday?", replyToMessageId: drafted.resultMessageId });

    // The reply turn only answers: no parts, no further replies.
    const answering = await dispatch(handlers, await taskById(channel.id, reply.id));
    expect((await assignPart(answering, writer!.id)).status).toBe("reply_turn");
    expect((await replyInChannel(handle.db, { userId, taskId: answering.id, runId: answering.runId!, messageId: reply.requestMessageId, text: "?", operationId: "reply-in-reply" })).status).toBe("reply_turn");
    const answered = await finish(handlers, answering);
    expect((await history(channel.id)).find((row) => row.id === answered.resultMessageId)).toMatchObject({ text: "The 3rd.", replyToMessageId: reply.requestMessageId });
    const continuation = (await tasksOf()).find((row) => row.kind === "continuation")!;
    expect(continuation).toMatchObject({ recipientBotId: writer!.id, parentTaskId: writing.id, requestMessageId: answered.resultMessageId });

    // The rest of the request's reply allowance fits; one more does not. A member cannot reply to itself.
    const resumed = await dispatch(handlers, await taskById(channel.id, continuation.id));
    const again = (operationId: string, messageId = drafted.resultMessageId!) => replyInChannel(handle.db, { userId, taskId: resumed.id, runId: resumed.runId!, messageId, text: "And the time?", operationId });
    expect((await again("reply-own", reply.requestMessageId)).status).toBe("own_message");
    for (let count = 2; count <= CHANNEL_REPLY_LIMIT; count++) expect((await again(`reply-${count}`)).status).toBe("created");
    expect((await again("reply-2")).status).toBe("replayed");
    expect((await again("reply-over")).status).toBe("limit");
  });

  test("channel_transfer hands the same task to another member when the turn ends; its answer reports where the task reported", async () => {
    vi.stubEnv("TOOL_POLICY_MODE", "always_allow");
    onTestFinished(() => { vi.unstubAllEnvs(); });
    const { channel, bots: [writer, reviewer, editor] } = await channelWith("Writer", "Reviewer", "Editor");
    const asked = await send(channel.id, `${mentionTag("Writer", writer!.id)} review the plan`);
    const { handlers } = await emulated([
      { response: { kind: "tool-calls", calls: [{ id: "transfer-1", name: "channel_transfer", arguments: JSON.stringify({ recipientAgentId: reviewer!.id, task: "please review the plan", expectedResult: "review notes", sourceMessageIds: [asked.message.id] }) }] } },
      answer("Handing over."), answer("Notes: looks good."), answer("Asked the editor."), answer("Edited."), answer("Final."),
    ]);
    const task = asked.tasks[0]!;
    const moved = await complete(handlers, task);
    expect(moved).toMatchObject({ id: task.id, status: "queued", recipientBotId: reviewer!.id, requestedByBotId: writer!.id, executionThreadId: null, runId: null, resultMessageId: null });
    expect(moved.request).toMatchObject({ author: { kind: "bot", botId: writer!.id }, text: `${mentionTag("Reviewer", reviewer!.id)} please review the plan\n\nExpected result: review notes`, replyToMessageId: asked.message.id });
    expect((await history(channel.id)).filter((row) => row.text === "Handing over.")).toEqual([]);
    expect((await tasksOf()).find((row) => row.id === task.id)).toMatchObject({ assignmentCount: 1, pendingTransfer: null });
    const reviewed = await complete(handlers, moved);
    expect(reviewed).toMatchObject({ id: task.id, status: "completed" });
    expect((await history(channel.id)).find((row) => row.id === reviewed.resultMessageId)).toMatchObject({ text: "Notes: looks good.", author: { kind: "bot", botId: reviewer!.id }, replyToMessageId: moved.request.id });

    // A transferred part still reports to its giver: the giver continues once the new owner answers.
    const second = await send(channel.id, `${mentionTag("Writer", writer!.id)} get it edited`);
    const giver = await dispatch(handlers, second.tasks[0]!);
    const part = await givePart(giver, reviewer!.id);
    await finish(handlers, giver);
    const passing = await dispatch(handlers, part);
    const transfer = (operationId: string, recipientBotId = editor!.id) => transferChannelTask(handle.db, {
      userId, taskId: part.id, runId: passing.runId!, recipientBotId, text: "please edit", expectedResult: "the edit", operationId, sourceMessageIds: [part.request.id],
    });
    expect((await transfer("t-self", reviewer!.id)).status).toBe("self");
    expect((await transfer("t-1")).status).toBe("transferred");
    expect((await transfer("t-1")).status).toBe("replayed");
    expect((await transfer("t-2")).status).toBe("already_transferred");
    const handed = await finish(handlers, passing);
    expect(handed).toMatchObject({ id: part.id, kind: "subtask", status: "queued", recipientBotId: editor!.id, parentTaskId: giver.id });
    expect((await tasksOf()).filter((row) => row.kind === "continuation")).toEqual([]);
    const edited = await complete(handlers, handed);
    expect((await tasksOf()).find((row) => row.kind === "continuation")).toMatchObject({ parentTaskId: giver.id, requestMessageId: edited.resultMessageId });
    expect((await tasksOf()).find((row) => row.id === giver.id)).toMatchObject({ assignmentCount: 2 });
  });

  test("channel_cancel drops other work the member owns, with its running parts, when a person asks; it never waits as stopped work", async () => {
    vi.stubEnv("TOOL_POLICY_MODE", "always_allow");
    onTestFinished(() => { vi.unstubAllEnvs(); });
    const { channel, bots: [writer, reviewer] } = await channelWith("Writer", "Reviewer");
    const steps = [answer("Asked the reviewer."), answer("(the cancel call)"), answer("Dropped the old draft."), answer("Too late.")];
    const { handlers } = await emulated(steps);
    const first = await send(channel.id, `${mentionTag("Writer", writer!.id)} draft the old plan`);
    const giver = await dispatch(handlers, first.tasks[0]!);
    const part = await givePart(giver, reviewer!.id);
    await finish(handlers, giver);
    const reviewing = await dispatch(handlers, part);

    const second = await send(channel.id, `${mentionTag("Writer", writer!.id)} drop the old plan`);
    const current = await dispatch(handlers, second.tasks[0]!);
    const cancel = (targetTaskId: string) => cancelOwnedChannelWork(handle.db, { userId, taskId: current.id, runId: current.runId!, targetTaskId });
    expect((await cancel(current.id)).status).toBe("own_run");
    const theirs = await send(channel.id, `${mentionTag("Reviewer", reviewer!.id)} something else`);
    expect((await cancel(theirs.tasks[0]!.id)).status).toBe("not_owner");

    steps[1] = { response: { kind: "tool-calls", calls: [{ id: "cancel-1", name: "channel_cancel", arguments: JSON.stringify({ taskId: part.id }) }] } };
    const run = { userId, threadId: current.executionThreadId!, runId: current.runId! };
    await handlers["run.continue"](run, await requireJob({ name: "run.continue", payload: run }));
    // The running part was asked to stop; it ends cancelled, wakes nobody and waits for nobody.
    const stopped = await finish(handlers, reviewing);
    expect(stopped.status).toBe("cancelled");
    expect((await tasksOf()).filter((row) => row.kind === "continuation")).toEqual([]);
    expect((await (await call("GET", `/api/channels/${channel.id}/tasks?state=stopped`)).json() as { tasks: ChannelTask[] }).tasks).toEqual([]);
    expect((await history(channel.id)).find((row) => row.kind === "activity" && row.text.startsWith("Cancelled")))
      .toMatchObject({ text: "Cancelled \"@Writer draft the old plan\" at the request of Owner.", author: { kind: "bot", botId: writer!.id }, replyToMessageId: first.message.id });
    expect((await cancel(part.id)).status).toBe("ended");
  });

  test("a part that needs another part's result waits for it, then gets its answer and the group rules", async () => {
    const { channel, bots: [lead, writer, reviewer] } = await channelWith("Lead", "Writer", "Reviewer");
    const { emulator, handlers } = await emulated([answer("Cinderella draft."), answer("Looks good.")]);
    const asked = await send(channel.id, `${mentionTag("Lead", lead!.id)} have one write a story and another review it`);
    const leadTask = asked.tasks[0]!;
    await handlers["channel.task"]({ userId, taskId: leadTask.id }, await requireJob({ name: "channel.task", payload: { userId, taskId: leadTask.id } }));
    const running = await readTask(leadTask);
    const give = (recipientBotId: string, text: string, operationId: string, dependsOn?: string[]) => assignChannelSubtask(handle.db, {
      userId, fromTaskId: leadTask.id, fromRunId: running.runId!, recipientBotId, text, operationId, expectedResult: "the text", sourceMessageIds: [asked.message.id], ...(dependsOn ? { dependsOn } : {}),
    });
    const write = await give(writer!.id, "Write a 400-word Cinderella story", "give-write");
    expect(write.status).toBe("created");
    const writeTask = (write as { task: { id: string } }).task;
    // Awaiting the task that gave this part would create a cycle.
    expect((await give(reviewer!.id, "Review", "give-bad", [leadTask.id])).status).toBe("bad_dependency");
    const review = await give(reviewer!.id, "Review the story", "give-review", [writeTask.id]);
    const reviewTask = (review as { task: { id: string } }).task;

    // The review waits: its job retires and it stays queued, with no run.
    await handlers["channel.task"]({ userId, taskId: reviewTask.id }, await requireJob({ name: "channel.task", payload: { userId, taskId: reviewTask.id } }));
    expect(await taskById(channel.id, reviewTask.id)).toMatchObject({ status: "queued", runId: null });
    const written = await complete(handlers, await taskById(channel.id, writeTask.id));
    expect(written.status).toBe("completed");
    // The draft's end offers the review again; it runs with the draft's answer and the rules.
    const reviewed = await complete(handlers, await taskById(channel.id, reviewTask.id));
    expect(reviewed.status).toBe("completed");
    const turn = (emulator.requests[1]!.body as { messages: SentMessage[] }).messages.filter((message) => message.role === "user").at(-1)!.content as string;
    expect(packetData(turn).partsThisWaitedFor).toEqual([{ member: "Writer", status: "completed", answer: "Cinderella draft.", messageId: expect.any(String), attachments: [] }]);
    // The turn speaks to the member, keeps the work in the group, and carries who asked and the expected result.
    expect(turn).toMatch(/^Take this group turn as the member identified by recipient/);
    expect(turn).toContain("Keep member collaboration in this group.");
    expect(turn).toContain("let the interface display your name");
    const packet = packetData(turn);
    expect(JSON.stringify(packet.recipient)).toContain("Reviewer");
    expect(packet.task.kind).toBe("subtask");
    expect(JSON.stringify(packet.task.requestedBy)).toContain("Lead");
    expect(packet.request.text.trimEnd().endsWith("Review the story\n\nExpected result: the text")).toBe(true);
  });

  test("the assignment cap covers the whole root, including nested parts and retries; reaching it pauses the tree until the person continues", async () => {
    const { channel, bots: [lead, writer, reviewer] } = await channelWith("Lead", "Writer", "Reviewer");
    const { handlers } = await emulated([]);
    const root = await dispatch(handlers, (await send(channel.id, `${mentionTag("Lead", lead!.id)} make a plan`)).tasks[0]!);
    const child = await dispatch(handlers, await givePart(root, writer!.id));
    expect(child.status).toBe("admitted");
    const nested = CHANNEL_ASSIGNMENT_LIMIT - 1;
    for (let index = 0; index < nested; index++) await givePart(child, reviewer!.id, { operationId: `nested-${index}` });
    expect(await assignPart(child, reviewer!.id, { operationId: `nested-${nested - 1}` })).toMatchObject({ status: "replayed" });
    expect((await tasksOf()).find((task) => task.id === root.id)).toMatchObject({ assignmentCount: CHANNEL_ASSIGNMENT_LIMIT });

    // One more pauses the whole tree: queued parts now, and the running turns once they stop.
    const paused = await assignPart(child, reviewer!.id);
    expect(paused).toEqual({ status: "paused", runs: expect.arrayContaining([
      { threadId: root.executionThreadId, runId: root.runId }, { threadId: child.executionThreadId, runId: child.runId },
    ]) });
    expect((await tasksOf()).filter((task) => task.kind === "subtask")).toHaveLength(CHANNEL_ASSIGNMENT_LIMIT);
    expect((await tasksOf()).filter((task) => task.status === "paused")).toHaveLength(nested);
    for (const task of [root, child]) {
      expect((await call("POST", `/api/channels/${channel.id}/tasks/${task.id}/stop`)).status).toBe(200);
      await finish(handlers, task);
    }
    expect(await readTask(child)).toMatchObject({ status: "paused", discardReason: "assignment_limit", resultMessageId: null });
    const stopped = async () => (await (await call("GET", `/api/channels/${channel.id}/tasks?state=stopped`)).json() as { tasks: ChannelTask[] }).tasks;
    expect((await stopped()).map((task) => task.status)).toEqual(Array(CHANNEL_ASSIGNMENT_LIMIT + 1).fill("paused"));

    // Continue on one paused task queues the tree again and starts its counter over.
    expect((await call("POST", `/api/channels/${channel.id}/tasks/${child.id}/resume`, { recipientBotId: null })).status).toBe(200);
    expect(await stopped()).toEqual([]);
    expect((await tasksOf()).filter((task) => task.status === "queued")).toHaveLength(CHANNEL_ASSIGNMENT_LIMIT + 1);
    expect((await tasksOf()).find((task) => task.id === root.id)).toMatchObject({ assignmentCount: 0 });
  });

  test("Cancel on work paused at the limit drops the tree's paused work", async () => {
    const { channel, bots: [lead, writer] } = await channelWith("Lead", "Writer");
    const { handlers } = await emulated([]);
    const root = await dispatch(handlers, (await send(channel.id, `${mentionTag("Lead", lead!.id)} make a plan`)).tasks[0]!);
    for (let index = 0; index < CHANNEL_ASSIGNMENT_LIMIT; index++) await givePart(root, writer!.id, { operationId: `capped-${index}` });
    expect((await assignPart(root, writer!.id)).status).toBe("paused");
    const queuedPart = (await tasksOf()).find((task) => task.kind === "subtask")!;
    expect((await call("POST", `/api/channels/${channel.id}/tasks/${queuedPart.id}/cancel`)).status).toBe(200);
    expect((await tasksOf()).filter((task) => task.status === "paused")).toEqual([]);
    expect((await tasksOf()).filter((task) => task.kind === "subtask").map((task) => task.status)).toEqual(Array(CHANNEL_ASSIGNMENT_LIMIT).fill("discarded"));
    // The root's turn was still stopping: it ends cancelled and dealt with, not paused again.
    expect((await call("POST", `/api/channels/${channel.id}/tasks/${root.id}/stop`)).status).toBe(200);
    expect(await finish(handlers, root)).toMatchObject({ status: "cancelled" });
    expect((await (await call("GET", `/api/channels/${channel.id}/tasks?state=stopped`)).json() as { tasks: ChannelTask[] }).tasks).toEqual([]);
  });

  test("a turn the limit asked to stop that ends on its own first still waits paused, so its tree stays one piece of paused work", async () => {
    const { channel, bots: [lead, writer] } = await channelWith("Lead", "Writer");
    const { handlers } = await emulated([answer("Gave the parts.")]);
    const root = await dispatch(handlers, (await send(channel.id, `${mentionTag("Lead", lead!.id)} make a plan`)).tasks[0]!);
    for (let index = 0; index < CHANNEL_ASSIGNMENT_LIMIT; index++) await givePart(root, writer!.id, { operationId: `raced-${index}` });
    expect((await assignPart(root, writer!.id)).status).toBe("paused");
    // The lead's turn ends before the stop reaches it: the run completes with the stop requested.
    const run = { userId, threadId: root.executionThreadId!, runId: root.runId! };
    await handlers["run.continue"](run, await requireJob({ name: "run.continue", payload: run }));
    await handle.db.update(runs).set({ stopRequestedAt: new Date() }).where(eq(runs.id, root.runId!));
    const result = { userId, taskId: root.id, runId: root.runId! };
    await handlers["channel.result"](result, await requireJob({ name: "channel.result", payload: result }));
    expect(await readTask(root)).toMatchObject({ status: "paused", discardReason: "assignment_limit", resultMessageId: null });
    const stopped = (await (await call("GET", `/api/channels/${channel.id}/tasks?state=stopped`)).json() as { tasks: ChannelTask[] }).tasks;
    expect(stopped.map((task) => task.status)).toEqual(Array(CHANNEL_ASSIGNMENT_LIMIT + 1).fill("paused"));
    expect(stopped.find((task) => task.id === root.id)).toBeDefined();
  });

  test("an assignment past the parallel limit stays queued and runs after an active assignment settles", async () => {
    const names = Array.from({ length: CHANNEL_PARALLEL_LIMIT }, (_, index) => `Member ${index + 1}`);
    const { channel, bots: [lead, ...members] } = await channelWith("Lead", ...names);
    const { handlers } = await emulated([answer("Lead done")]);
    const root = await dispatch(handlers, (await send(channel.id, `${mentionTag("Lead", lead!.id)} start work`)).tasks[0]!);
    const earlier: ChannelTask[] = [];
    for (const member of members.slice(0, -1)) earlier.push(await givePart(root, member!.id));
    const last = await givePart(root, members.at(-1)!.id);
    const waitingJob = { name: "channel.task", payload: { userId, taskId: last.id } } as const;
    // Try the youngest job first to check FIFO, then again after every place is occupied.
    expect((await dispatch(handlers, last)).status).toBe("queued");
    for (const part of earlier) expect((await dispatch(handlers, part)).status).toBe("admitted");
    const before = await requireJob(waitingJob);
    expect((await dispatch(handlers, last)).status).toBe("queued");
    expect((await requireJob(waitingJob)).revision).toBeGreaterThan(before.revision);
    await finish(handlers, root);
    expect((await dispatch(handlers, last)).status).toBe("admitted");
  });

  test("a person goes first until a task answering a person is already running", async () => {
    // As many parts as places, and as many person requests: the requests fill every place first.
    const workers = Array.from({ length: CHANNEL_PARALLEL_LIMIT }, (_, index) => `Worker ${index + 1}`);
    const askers = Array.from({ length: CHANNEL_PARALLEL_LIMIT }, (_, index) => `Asked ${index + 1}`);
    const { channel, bots: [lead, ...rest] } = await channelWith("Lead", ...workers, ...askers);
    const { handlers } = await emulated([answer("Lead done")]);
    const root = await dispatch(handlers, (await send(channel.id, `${mentionTag("Lead", lead!.id)} start work`)).tasks[0]!);
    const parts: ChannelTask[] = [];
    for (const worker of rest.slice(0, workers.length)) parts.push(await givePart(root, worker!.id));
    const requests: ChannelTask[] = [];
    for (const [index, asked] of rest.slice(workers.length).entries()) {
      requests.push((await send(channel.id, `${mentionTag(askers[index]!, asked!.id)} request ${index + 1}`)).tasks[0]!);
    }
    await finish(handlers, root);
    expect((await dispatch(handlers, parts[0]!)).status).toBe("queued");
    expect((await dispatch(handlers, requests[0]!)).status).toBe("admitted");
    // With a person's request running, the rest go oldest first: the parts before the other requests.
    expect((await dispatch(handlers, requests[1]!)).status).toBe("queued");
    expect((await dispatch(handlers, parts.at(-1)!)).status).toBe("queued");
    for (const part of parts.slice(0, -1)) expect((await dispatch(handlers, part)).status).toBe("admitted");
  });

  test("the same bot has one active assignment across channels", async () => {
    const { channel, bots: [writer] } = await channelWith("Writer");
    const other = await channelWith();
    expect((await call("PUT", `/api/channels/${other.channel.id}/members/${writer!.id}`)).status).toBe(200);
    const { handlers } = await emulated([answer("Done")]);
    const first = (await send(channel.id, "First job")).tasks[0]!;
    const second = (await send(other.channel.id, "Second job")).tasks[0]!;
    const attempts = await Promise.all([dispatch(handlers, first), dispatch(handlers, second)]);
    expect(attempts.map((task) => task.status).sort()).toEqual(["admitted", "queued"]);
    await finish(handlers, attempts.find((task) => task.status === "admitted")!);
    expect((await dispatch(handlers, attempts.find((task) => task.status === "queued")!)).status).toBe("admitted");
  });

  test("a dependency in another branch wakes its waiting task when the dependency settles", async () => {
    const { channel, bots: [lead, writer, reviewer, researcher, editor] } = await channelWith("Lead", "Writer", "Reviewer", "Researcher", "Editor");
    const { handlers } = await emulated([answer("Lead done"), answer("Writer done"), answer("Research done")]);
    const root = await dispatch(handlers, (await send(channel.id, `${mentionTag("Lead", lead!.id)} start work`)).tasks[0]!);
    const firstBranch = await givePart(root, writer!.id);
    const secondBranch = await givePart(root, reviewer!.id);
    await finish(handlers, root);
    const first = await dispatch(handlers, firstBranch);
    const second = await dispatch(handlers, secondBranch);
    const research = await givePart(first, researcher!.id);
    const editing = await givePart(second, editor!.id, { dependsOn: [research.id] });
    expect((await dispatch(handlers, editing)).status).toBe("queued");
    const editingJob = { name: "channel.task", payload: { userId, taskId: editing.id } } as const;
    const asleep = await requireJob(editingJob);
    expect(await dispatch(handlers, editing)).toMatchObject({ status: "queued", runId: null });
    expect(await requireJob(editingJob)).toEqual(asleep);
    await finish(handlers, first);
    await complete(handlers, research);
    expect((await requireJob(editingJob)).revision).toBeGreaterThan(asleep.revision);
    expect((await dispatch(handlers, editing)).status).toBe("admitted");
  });

  test("workspace folders serialize overlapping work while disjoint folders run in parallel", async () => {
    const { channel, bots: [lead, writer, reviewer, editor] } = await channelWith("Lead", "Writer", "Reviewer", "Editor");
    const { handlers } = await emulated([answer("Lead done"), answer("Writer done")]);
    const root = await dispatch(handlers, (await send(channel.id, `${mentionTag("Lead", lead!.id)} start work`)).tasks[0]!);
    const first = await givePart(root, writer!.id, { resources: ["workspace:/workspace/draft"] });
    const overlap = await givePart(root, reviewer!.id, { resources: ["workspace:/workspace/draft/art"] });
    const disjoint = await givePart(root, editor!.id, { resources: ["workspace:/workspace/draft-old"] });
    await finish(handlers, root);

    const holder = await dispatch(handlers, first);
    expect(holder.status).toBe("admitted");
    expect(await dispatch(handlers, overlap)).toMatchObject({ status: "queued", runId: null });
    expect((await dispatch(handlers, disjoint)).status).toBe("admitted");
    const waitingJob = { name: "channel.task", payload: { userId, taskId: overlap.id } } as const;
    const deferred = await requireJob(waitingJob);
    await finish(handlers, holder);
    expect((await requireJob(waitingJob)).revision).toBeGreaterThan(deferred.revision);
    expect((await dispatch(handlers, overlap)).status).toBe("admitted");
  });

  test("browser admissions are exclusive across channels, FIFO among waiters, and scoped to the owner", async () => {
    const { handlers } = await emulated([answer("First browser done"), answer("Second browser done")]);
    async function browserPart(owner: string, label: string) {
      const channel = await createChannel(handle.db, { userId: owner, name: label });
      const [lead, member] = await Promise.all(["Lead", "Member"].map((name) => createBot(handle.db, { userId: owner, name })));
      for (const bot of [lead!, member!]) await addChannelMember(handle.db, { userId: owner, channelId: channel.id, botId: bot.id });
      const root = await assignChannelTask(handle.db, {
        userId: owner, channelId: channel.id, recipientBotId: lead!.id, text: "Delegate browser work", operationId: "root",
      });
      if (root.status !== "created") throw new Error(`Expected a root task, got ${root.status}`);
      const start = { userId: owner, taskId: root.task.id };
      await handlers["channel.task"](start, await requireJob({ name: "channel.task", payload: start }));
      const [admitted] = await handle.db.select().from(channelTasks).where(and(eq(channelTasks.userId, owner), eq(channelTasks.id, root.task.id)));
      const part = await assignChannelSubtask(handle.db, {
        userId: owner, fromTaskId: admitted!.id, fromRunId: admitted!.runId!, recipientBotId: member!.id,
        text: "Use the browser", operationId: "part", expectedResult: "Done", sourceMessageIds: [root.task.request.id], resources: ["browser"],
      });
      if (part.status !== "created") throw new Error(`Expected a browser task, got ${part.status}`);
      return part.task;
    }

    // Create this task first, but give it a FIFO place only after another task is waiting.
    const youngerWaiter = await browserPart(userId, "Offered third");
    const first = await browserPart(userId, "Offered concurrently");
    const second = await browserPart(userId, "Offered concurrently");
    const stranger = await seedActor(handle.db);
    strangers.push(stranger);
    const foreign = await browserPart(stranger, "Foreign");
    const foreignStart = { userId: stranger, taskId: foreign.id };
    await handlers["channel.task"](foreignStart, await requireJob({ name: "channel.task", payload: foreignStart }));
    const [foreignHolder] = await handle.db.select().from(channelTasks).where(and(eq(channelTasks.userId, stranger), eq(channelTasks.id, foreign.id)));
    expect(foreignHolder?.status).toBe("admitted");

    const attempts = await Promise.all([dispatch(handlers, first), dispatch(handlers, second)]);
    expect(attempts.map((task) => task.status).sort()).toEqual(["admitted", "queued"]);
    const holder = attempts.find((task) => task.status === "admitted")!;
    const olderWaiter = attempts.find((task) => task.status === "queued")!;
    expect(await dispatch(handlers, youngerWaiter)).toMatchObject({ status: "queued", runId: null });
    const olderJob = { name: "channel.task", payload: { userId, taskId: olderWaiter.id } } as const;
    const deferred = await requireJob(olderJob);
    await finish(handlers, holder);
    expect((await requireJob(olderJob)).revision).toBeGreaterThan(deferred.revision);
    // Offer the younger waiter first, while the browser is free.
    expect(await dispatch(handlers, youngerWaiter)).toMatchObject({ status: "queued", runId: null });
    const next = await dispatch(handlers, olderWaiter);
    expect(next.status).toBe("admitted");
    await finish(handlers, next);
    expect((await dispatch(handlers, youngerWaiter)).status).toBe("admitted");
  });

  test("every source message must be visible in the assignment's channel", async () => {
    const { channel, bots: [lead, writer] } = await channelWith("Lead", "Writer");
    const other = await channelWith();
    const service = createChannelService(handle.db);
    const elsewhere = await service.postNote({ kind: "person", userId }, other.channel.id, "Other channel");
    const stranger = await seedActor(handle.db);
    strangers.push(stranger);
    const foreignChannel = ChannelRecordSchema.parse(await (await call("POST", "/api/channels", { name: "Private" }, stranger)).json());
    const foreign = await service.postNote({ kind: "person", userId: stranger }, foreignChannel.id, "Private message");
    const { handlers } = await emulated([]);
    const root = await dispatch(handlers, (await send(channel.id, `${mentionTag("Lead", lead!.id)} start work`)).tasks[0]!);
    for (const fromOutside of [elsewhere, foreign]) {
      expect(await assignPart(root, writer!.id, { sourceMessageIds: [root.request.id, fromOutside.id] })).toEqual({ status: "bad_source" });
    }
    expect(await history(channel.id)).toHaveLength(1);
  });

  test("tool history pages visible messages, reads long text by offset and hides foreign history", async () => {
    const { channel, bots: [writer] } = await channelWith("Writer");
    const actor = { kind: "bot", userId, botId: writer!.id } as const;
    const text = "🧪".repeat(9_000) + "end";
    const { long, activity } = await handle.db.transaction(async (tx) => {
      const group = (await lockChannel(tx, userId, channel.id))!;
      for (let i = 0; i < 101; i++) await writeChannelMessage(tx, group, { kind: "person", userId }, `Message ${i}`);
      const long = (await writeChannelMessage(tx, group, actor, text))!;
      const activity = (await writeChannelMessage(tx, group, actor, "Working", { kind: "activity" }))!;
      return { long, activity };
    });
    const latest = await readChannelToolHistory(handle.db, actor, channel.id, {});
    if (!latest || !("messages" in latest)) throw new Error("Expected a history page");
    expect(latest.messages).toHaveLength(100);
    expect(latest.messages[0]?.seq).toBe(3);
    expect(latest.messages.at(-1)).toMatchObject({ id: long.id, text: expect.stringMatching(/end$/) });
    expect(latest.olderBefore).toBe(3);
    const older = await readChannelToolHistory(handle.db, actor, channel.id, { beforeSequence: latest.olderBefore! });
    expect(older).toMatchObject({ messages: [{ seq: 1 }, { seq: 2 }], olderBefore: null });
    const first = await readChannelToolHistory(handle.db, actor, channel.id, { messageId: long.id });
    expect(first).toMatchObject({ message: { text: text.slice(0, 16_000) }, nextOffset: 16_000 });
    const rest = await readChannelToolHistory(handle.db, actor, channel.id, { messageId: long.id, offset: 16_000 });
    expect(rest).toMatchObject({ message: { text: text.slice(16_000) }, nextOffset: null });
    expect(await readChannelToolHistory(handle.db, actor, channel.id, { messageId: activity.id })).toBeUndefined();
    const stranger = await seedActor(handle.db);
    strangers.push(stranger);
    expect(await readChannelToolHistory(handle.db, { ...actor, userId: stranger }, channel.id, {})).toBeUndefined();
    expect(await readChannelToolHistory(handle.db, { ...actor, userId: stranger }, channel.id, { messageId: long.id })).toBeUndefined();
  });

  test("a bot sends a request to a group from its own chat; identity comes from the server", async () => {
    const { channel, bots: [writer, reviewer] } = await channelWith("Writer", "Reviewer");
    const outsider = await createBot(handle.db, { userId, name: "Outsider" });
    const base = { userId, senderBotId: writer!.id, channelId: channel.id, text: "Please review the plan.", recipientAgentIds: [reviewer!.id, writer!.id], operationId: "handoff:call-1" };
    const sent = await handoffToChannel(handle.db, base);
    // The sender is never its own recipient; the message is the sender's, the task says who asked.
    expect(sent).toMatchObject({ status: "created", routing: "addressed", message: { authorKind: "bot", authorBotId: writer!.id }, tasks: [{ recipientBotId: reviewer!.id, requestedByBotId: writer!.id }] });
    expect(await handoffToChannel(handle.db, base)).toMatchObject({ status: "replayed" });
    expect(await handoffToChannel(handle.db, { ...base, text: "other" })).toEqual({ status: "operation_conflict" });
    // A bot of the same host hands work to a group it is not in; with no lead, a request that names nobody is refused.
    expect(await handoffToChannel(handle.db, { ...base, senderBotId: outsider.id, operationId: "handoff:call-2" })).toMatchObject({
      status: "created", message: { authorBotId: outsider.id }, tasks: expect.arrayContaining([expect.objectContaining({ recipientBotId: reviewer!.id }), expect.objectContaining({ recipientBotId: writer!.id })]),
    });
    expect(await handoffToChannel(handle.db, { ...base, recipientAgentIds: [outsider.id], operationId: "handoff:call-4" })).toEqual({ status: "not_found" });
    expect(await handoffToChannel(handle.db, { ...base, recipientAgentIds: [], operationId: "handoff:call-3" })).toEqual({ status: "lead_required" });
    expect((await listChannelsForBot(handle.db, { userId })).map((row) => row.id)).toContain(channel.id);
    // A person can never post as a bot: the composer body has no author.
    expect((await call("POST", `/api/channels/${channel.id}/send`, { text: "x", operationId: "x1", authorBotId: writer!.id })).status).toBe(400);
    expect((await history(channel.id))[0]).toMatchObject({ author: { kind: "bot", botId: writer!.id }, tasks: [{ recipientBotId: reviewer!.id }] });
  });

  test("a group task keeps who started its root request: a person, a bot or a routine", async () => {
    const { channel, bots: [writer, reviewer] } = await channelWith("Writer", "Reviewer");
    const fromPerson = await send(channel.id, `${mentionTag("Reviewer", reviewer!.id)} check this`);
    const base = { userId, senderBotId: writer!.id, channelId: channel.id, text: "Please review the plan.", recipientAgentIds: [reviewer!.id] };
    const fromBot = await handoffToChannel(handle.db, { ...base, operationId: "handoff:origin-bot" });
    const fromRoutine = await handoffToChannel(handle.db, { ...base, operationId: "handoff:origin-routine", rootInitiator: "routine" });
    const origin = async (taskId: string) => (await tasksOf()).find((task) => task.id === taskId)?.rootInitiator;
    expect(await origin(fromPerson.tasks[0]!.id)).toBe("person");
    expect(fromBot.status === "created" && await origin(fromBot.tasks[0]!.id)).toBe("bot");
    expect(fromRoutine.status === "created" && await origin(fromRoutine.tasks[0]!.id)).toBe("routine");
    const sends = await handle.db.select().from(channelSends).where(eq(channelSends.userId, userId));
    expect(sends.map((row) => row.rootInitiator).sort()).toEqual(["bot", "person", "routine"]);
  });

  test("archive stops the group's work and keeps its history; restore reopens it", async () => {
    const { channel, bots: [writer, reviewer] } = await channelWith("Writer", "Reviewer");
    const { handlers } = await emulated([]);
    const queued = await send(channel.id, `${mentionTag("Writer", writer!.id)} later`);
    const running = await send(channel.id, `${mentionTag("Reviewer", reviewer!.id)} now`);
    await handlers["channel.task"]({ userId, taskId: running.tasks[0]!.id }, await requireJob({ name: "channel.task", payload: { userId, taskId: running.tasks[0]!.id } }));
    const admitted = await readTask(running.tasks[0]!);
    expect((await call("PATCH", `/api/channels/${channel.id}`, { archived: true })).status).toBe(200);
    // The running task's run is asked to stop; the queued task is discarded when its job runs.
    expect((await getRunForThreadUser(handle.db, { userId, threadId: admitted.executionThreadId!, runId: admitted.runId! }))?.stopRequestedAt).toBeTruthy();
    await handlers["channel.task"]({ userId, taskId: queued.tasks[0]!.id }, await requireJob({ name: "channel.task", payload: { userId, taskId: queued.tasks[0]!.id } }));
    expect(await readTask(queued.tasks[0]!)).toMatchObject({ status: "discarded", discardReason: "channel_archived" });
    expect((await call("POST", `/api/channels/${channel.id}/send`, { text: "hi", operationId: "late" })).status).toBe(409);
    expect((await call("POST", `/api/channels/${channel.id}/messages`, { text: "hi" })).status).toBe(409);
    const archivedList = await (await call("GET", "/api/channels?archived=true")).json() as { channels: { id: string }[] };
    expect(archivedList.channels.map((row) => row.id)).toEqual([channel.id]);
    expect(((await (await call("GET", "/api/channels")).json()) as { channels: unknown[] }).channels).toEqual([]);
    expect(await history(channel.id)).toHaveLength(2);
    expect((await call("PATCH", `/api/channels/${channel.id}`, { archived: false })).status).toBe(200);
    expect((await send(channel.id, `${mentionTag("Writer", writer!.id)} back`)).tasks).toHaveLength(1);
  });

  test("removing a member stops its open tasks in the group: its running turn is asked to stop and its queued work is discarded", async () => {
    const { channel, bots: [writer, reviewer] } = await channelWith("Writer", "Reviewer");
    const { handlers } = await emulated([]);
    const running = await dispatch(handlers, (await send(channel.id, `${mentionTag("Writer", writer!.id)} now`)).tasks[0]!);
    const queued = (await send(channel.id, `${mentionTag("Writer", writer!.id)} later`)).tasks[0]!;
    const other = (await send(channel.id, `${mentionTag("Reviewer", reviewer!.id)} keep going`)).tasks[0]!;
    expect((await call("DELETE", `/api/channels/${channel.id}/members/${writer!.id}`)).status).toBe(204);
    expect((await getRunForThreadUser(handle.db, { userId, threadId: running.executionThreadId!, runId: running.runId! }))?.stopRequestedAt).toBeTruthy();
    expect(await dispatch(handlers, queued)).toMatchObject({ status: "discarded", discardReason: "recipient_unavailable" });
    expect(await readTask(other)).toMatchObject({ status: "queued" });
  });

  test("group memories: a member saves facts every member then reads; the same text keeps one copy; forget matches the text; the limit holds", async () => {
    vi.stubEnv("TOOL_POLICY_MODE", "always_allow");
    onTestFinished(() => { vi.unstubAllEnvs(); });
    const { channel, bots: [writer, reviewer] } = await channelWith("Writer", "Reviewer");
    const { emulator, handlers } = await emulated([
      { response: { kind: "tool-calls", calls: [
        { id: "remember-1", name: "channel_remember", arguments: JSON.stringify({ text: "The launch is on Monday." }) },
        { id: "remember-2", name: "channel_remember", arguments: JSON.stringify({ text: "The launch is on Monday." }) },
      ] } },
      answer("Noted."), answer("Monday it is."),
    ]);
    await complete(handlers, (await send(channel.id, `${mentionTag("Writer", writer!.id)} remember the launch day`)).tasks[0]!);
    expect((await listChannelMemories(handle.db, { userId, channelId: channel.id })).map((row) => [row.text, row.createdByBotId])).toEqual([["The launch is on Monday.", writer!.id]]);
    await complete(handlers, (await send(channel.id, `${mentionTag("Reviewer", reviewer!.id)} when is the launch?`)).tasks[0]!);
    const turn = (emulator.requests.at(-1)!.body as { messages: SentMessage[] }).messages.filter((message) => message.role === "user").at(-1)!;
    expect(packetData(textOf(turn)).savedGroupMemories).toEqual(["The launch is on Monday."]);

    expect(await forgetChannelMemory(handle.db, { userId, channelId: channel.id, text: "the launch is on monday." })).toBe(true);
    expect(await forgetChannelMemory(handle.db, { userId, channelId: channel.id, text: "the launch is on monday." })).toBe(false);
    for (let index = 0; index < CHANNEL_MEMORY_LIMIT; index++) {
      expect((await saveChannelMemory(handle.db, { userId, channelId: channel.id, text: `Fact ${index}`, botId: null })).status).toBe("saved");
    }
    expect((await saveChannelMemory(handle.db, { userId, channelId: channel.id, text: "One more", botId: null })).status).toBe("limit");
    expect((await saveChannelMemory(handle.db, { userId, channelId: channel.id, text: "Fact 3", botId: null })).status).toBe("existing");
    const stranger = await seedActor(handle.db); strangers.push(stranger);
    expect(await listChannelMemories(handle.db, { userId: stranger, channelId: channel.id })).toEqual([]);
  });

  test("a member changes the group's members and instructions only in work a person started, and cannot remove itself", async () => {
    vi.stubEnv("TOOL_POLICY_MODE", "always_allow");
    onTestFinished(() => { vi.unstubAllEnvs(); });
    const { channel, bots: [writer, reviewer] } = await channelWith("Writer", "Reviewer");
    const editor = await createBot(handle.db, { userId, name: "Editor", description: "Editor work" });
    const call1 = (id: string, name: string, args: unknown) => ({ id, name, arguments: JSON.stringify(args) });
    const { emulator, handlers } = await emulated([
      { response: { kind: "tool-calls", calls: [
        call1("add", "channel_add_member", { agentId: editor.id }),
        call1("instructions", "channel_set_instructions", { instructions: "Answer in English." }),
        call1("self", "channel_remove_member", { agentId: writer!.id }),
        call1("remove", "channel_remove_member", { agentId: reviewer!.id }),
      ] } },
      answer("Updated the group."),
      { response: { kind: "tool-calls", calls: [call1("routine-add", "channel_add_member", { agentId: reviewer!.id })] } },
      answer("Could not."),
    ]);
    await complete(handlers, (await send(channel.id, `${mentionTag("Writer", writer!.id)} add the editor, set English, drop the reviewer`)).tasks[0]!);
    const record = ChannelRecordSchema.parse(await (await call("GET", `/api/channels/${channel.id}`)).json());
    expect(record.members.map((member) => member.name).sort()).toEqual(["Editor", "Writer"]);
    expect(record.instructions).toBe("Answer in English.");
    const results = (emulator.requests[1]!.body as { messages: { role: string; content: unknown }[] }).messages.filter((message) => message.role === "tool").map((message) => JSON.stringify(message.content));
    expect(results.some((text) => text.includes("Ask the person to remove you"))).toBe(true);

    // A routine's run in the group cannot change its members.
    const routine = await handoffToChannel(handle.db, { userId, senderBotId: writer!.id, channelId: channel.id, text: "daily check", recipientAgentIds: [editor.id], operationId: "handoff:routine", rootInitiator: "routine" });
    if (routine.status !== "created") throw new Error(routine.status);
    await complete(handlers, await taskById(channel.id, routine.tasks[0]!.id));
    expect(ChannelRecordSchema.parse(await (await call("GET", `/api/channels/${channel.id}`)).json()).members).toHaveLength(2);
  });

  test("create_channel and update_channel work from a bot's own chat, not inside a group task", async () => {
    const [writer, reviewer] = [await createBot(handle.db, { userId, name: "Writer" }), await createBot(handle.db, { userId, name: "Reviewer" })];
    const context = { db: handle.db, userId, threadId: crypto.randomUUID(), runId: crypto.randomUUID(), botId: writer.id, signal: new AbortController().signal, redeem() {}, effect: { id: "e1" } } as never;
    const created = await createChannelTool.execute({ name: "Launch", instructions: "Ship it.", memberAgentIds: [writer.id, reviewer.id], leadAgentId: writer.id }, {} as never, context) as { channelId: string };
    expect(created).toMatchObject({ name: "Launch", leadBotId: writer.id, members: [{ botId: writer.id }, { botId: reviewer.id }] });
    const updated = await updateChannelTool.execute({ channelId: created.channelId, removeMemberAgentIds: [reviewer.id], leadAgentId: null, archived: true }, {} as never, context);
    expect(updated).toMatchObject({ leadBotId: null, archived: true, members: [{ botId: writer.id }] });
    await expect(updateChannelTool.execute({ channelId: crypto.randomUUID(), name: "x" }, {} as never, context)).rejects.toThrow(/not found/);
  });

  test("the person lists, adds and deletes group memories; another owner sees none of them", async () => {
    const { channel } = await channelWith("Writer");
    const path = `/api/channels/${channel.id}/memories`;
    const added = await call("POST", path, { text: "Prices are in euros." });
    expect(added.status).toBe(201);
    const memory = ChannelMemorySchema.parse(await added.json());
    expect(memory).toMatchObject({ text: "Prices are in euros.", createdByBotId: null });
    expect((await call("POST", path, { text: "Prices are in euros." })).status).toBe(200);
    expect((await call("POST", path, { text: "x".repeat(501) })).status).toBe(400);
    expect(ChannelMemoryListSchema.parse(await (await call("GET", path)).json()).memories.map((row) => row.id)).toEqual([memory.id]);
    const stranger = await seedActor(handle.db); strangers.push(stranger);
    expect((await call("GET", path, undefined, stranger)).status).toBe(404);
    expect((await call("DELETE", `${path}/${memory.id}`, undefined, stranger)).status).toBe(404);
    expect((await call("DELETE", `${path}/${memory.id}`)).status).toBe(204);
    expect((await call("DELETE", `${path}/${memory.id}`)).status).toBe(404);
    for (let index = 0; index < CHANNEL_MEMORY_LIMIT; index++) await call("POST", path, { text: `Fact ${index}` });
    expect((await call("POST", path, { text: "One more" })).status).toBe(409);
  });

  test("send_to_channel from a bot's own chat starts a task that the member answers in the group", async () => {
    const { channel, bots: [writer, reviewer] } = await channelWith("Writer", "Reviewer");
    const { handlers } = await emulated([answer("Checked the plan.")]);
    const context = { db: handle.db, userId, threadId: crypto.randomUUID(), runId: crypto.randomUUID(), botId: writer!.id, initiator: "person", signal: new AbortController().signal, redeem() {}, effect: { id: "e-handoff" } } as never;
    const sent = await sendToChannel.execute({ channelId: channel.id, text: "Please check the launch plan", recipientAgentIds: [reviewer!.id] }, {} as never, context) as { tasks: { taskId: string }[] };
    const done = await complete(handlers, await taskById(channel.id, sent.tasks[0]!.taskId));
    expect(done.status).toBe("completed");
    expect((await history(channel.id)).find((row) => row.id === done.resultMessageId)).toMatchObject({ text: "Checked the plan.", author: { kind: "bot", botId: reviewer!.id } });
  });
  test("a context reset: members read only what comes after; a running turn finishes in its old thread and answers; the next turn starts a new thread", async () => {
    const { channel, bots: [writer] } = await channelWith("Writer");
    const { emulator, handlers } = await emulated([answer("Before."), answer("Still running."), answer("After.")]);
    const first = await send(channel.id, `${mentionTag("Writer", writer!.id)} the secret code is 42`);
    const done = await complete(handlers, first.tasks[0]!);
    const second = await send(channel.id, `${mentionTag("Writer", writer!.id)} second`);
    const running = await dispatch(handlers, second.tasks[0]!);
    expect(running.executionThreadId).toBe(done.executionThreadId);
    expect((await call("POST", `/api/channels/${channel.id}/reset`)).status).toBe(204);
    // A second reset with nothing new changes nothing; another owner cannot reset.
    expect((await call("POST", `/api/channels/${channel.id}/reset`)).status).toBe(204);
    const stranger = await seedActor(handle.db); strangers.push(stranger);
    expect((await call("POST", `/api/channels/${channel.id}/reset`, undefined, stranger)).status).toBe(404);
    const answered = await finish(handlers, running);
    expect(answered.status).toBe("completed");
    const third = await send(channel.id, `${mentionTag("Writer", writer!.id)} what is the code?`);
    const after = await complete(handlers, third.tasks[0]!);
    expect(after.executionThreadId).not.toBe(done.executionThreadId);
    const turn = textOf((emulator.requests.at(-1)!.body as { messages: SentMessage[] }).messages.filter((message) => message.role === "user").at(-1)!);
    expect(turn).not.toContain("secret code");
    expect(packetData(turn).history.map((row: { text: string }) => row.text)).toEqual(["Still running."]);
    // The new turn has no transcript of the old thread: one user message.
    expect((emulator.requests.at(-1)!.body as { messages: SentMessage[] }).messages.filter((message) => message.role === "user")).toHaveLength(1);
    // The person sees everything, with one divider; a member's history starts after it.
    const rows = await history(channel.id);
    expect(rows.filter((row) => row.kind === "context_reset")).toHaveLength(1);
    expect(rows.some((row) => row.text.includes("secret code"))).toBe(true);
    const read = await listChannelMessages(handle.db, { actor: { kind: "bot", userId, botId: writer!.id }, channelId: channel.id, limit: 50 });
    expect(read!.messages.some((row) => row.text.includes("secret code") || row.kind === "context_reset")).toBe(false);
    // The retired thread stays out of the bot's chats.
    const chats = await (await call("GET", `/api/bots/${writer!.id}/threads`)).json() as { threads: { id: string }[] };
    expect(chats.threads.map((thread) => thread.id)).not.toContain(done.executionThreadId);
  });

  test("the group summary stands in for older messages without hiding newer ones; a summary from before a reset is dropped", async () => {
    const { channel, bots: [writer, reviewer] } = await channelWith("Writer", "Reviewer");
    const { emulator, handlers } = await emulated([answer("W1."), answer("W2."), answer("R1.")]);
    await complete(handlers, (await send(channel.id, `${mentionTag("Writer", writer!.id)} draft one`)).tasks[0]!);
    await complete(handlers, (await send(channel.id, `${mentionTag("Writer", writer!.id)} draft two`)).tasks[0]!);
    const through = (await history(channel.id)).find((row) => row.text === "W1.")!.seq;
    await handle.db.update(channels).set({ summaryText: "Earlier: the Writer drafted one.", summaryThrough: through, summaryVersion: 1 }).where(eq(channels.id, channel.id));
    await complete(handlers, (await send(channel.id, `${mentionTag("Reviewer", reviewer!.id)} review`)).tasks[0]!);
    const packet = packetData(textOf((emulator.requests.at(-1)!.body as { messages: SentMessage[] }).messages.filter((message) => message.role === "user").at(-1)!));
    expect(packet.summaryOfEarlierMessages).toBe("Earlier: the Writer drafted one.");
    expect(packet.history.map((row: { text: string }) => row.text)).toEqual(["@Writer draft two", "W2."]);
    // Each posted answer queued the channel's summary job; a reset before it saves makes it stale.
    const scope = { userId, channelId: channel.id, botId: reviewer!.id };
    const receipt = await requireJob({ name: "channel.summary", payload: scope });
    expect((await call("POST", `/api/channels/${channel.id}/reset`)).status).toBe(204);
    expect(await saveChannelSummary(handle.db, scope, receipt, { read: { version: 1, resetSeq: 0 }, summary: { text: "Old", throughSeq: through + 5 } })).toBe("stale");
    const [row] = await handle.db.select().from(channels).where(eq(channels.id, channel.id));
    expect(row).toMatchObject({ summaryText: "", summaryVersion: 2 });
  });

  test("an isolated group tells its members to keep what they learn here; the person turns it on and off", async () => {
    const { channel, bots: [writer] } = await channelWith("Writer");
    const turnedOn = ChannelRecordSchema.parse(await (await call("PATCH", `/api/channels/${channel.id}`, { isolated: true })).json());
    expect(turnedOn.isolated).toBe(true);
    const { emulator, handlers } = await emulated([answer("Noted.")]);
    await complete(handlers, (await send(channel.id, `${mentionTag("Writer", writer!.id)} remember the client`)).tasks[0]!);
    const turn = textOf((emulator.requests.at(-1)!.body as { messages: SentMessage[] }).messages.filter((message) => message.role === "user").at(-1)!);
    expect(packetData(turn).isolated).toBe(true);
    expect(turn).toContain("Keep facts learned here within this group");
    expect(ChannelRecordSchema.parse(await (await call("PATCH", `/api/channels/${channel.id}`, { isolated: false })).json()).isolated).toBe(false);
    expect(ChannelRecordSchema.parse(await (await call("POST", "/api/channels", { name: "Private team", isolated: true })).json()).isolated).toBe(true);
  });
  test("a group routine posts its instruction to the group for its member, as a routine's root; a request still waiting coalesces the next one", async () => {
    const { channel, bots: [writer] } = await channelWith("Writer");
    const service = createScheduleService(handle.db);
    const routine = await service.create(userId, { botId: writer!.id, channelId: channel.id, name: "Standup", prompt: "Post the standup notes", cron: "*/5 * * * *", timezone: "UTC" });
    expect(routine.channelId).toBe(channel.id);
    // The routine's thread is the member's hidden thread in the group, not a new chat.
    const chats = await (await call("GET", `/api/bots/${writer!.id}/threads`)).json() as { threads: { id: string }[] };
    expect(chats.threads.map((thread) => thread.id)).not.toContain(routine.threadId);
    const due = new Date(Date.now() - 600_000);
    await handle.db.update(schedules).set({ nextRunAt: due }).where(eq(schedules.id, routine.id));
    await offerDueSchedule(handle.db, { userId, routineId: routine.id, scheduledFor: due, durable: true, minIntervalMs: 60_000, next: nextRoutineRun });
    const rows = await history(channel.id);
    expect(rows.at(-1)).toMatchObject({ text: "Post the standup notes", author: { kind: "person", name: "Routine: Standup" } });
    const [task] = (await tasksOf()).filter((row) => row.requestMessageId === rows.at(-1)!.id);
    expect(task).toMatchObject({ recipientBotId: writer!.id, rootInitiator: "routine", status: "queued" });
    // The next occurrence finds that request still waiting: it is skipped as coalesced.
    const later = new Date(due.getTime() + 300_000);
    await handle.db.update(schedules).set({ nextRunAt: later }).where(eq(schedules.id, routine.id));
    await offerDueSchedule(handle.db, { userId, routineId: routine.id, scheduledFor: later, durable: true, minIntervalMs: 60_000, next: nextRoutineRun });
    const fires = await handle.db.select().from(scheduleFires).where(eq(scheduleFires.scheduleId, routine.id)).orderBy(scheduleFires.scheduledFor);
    expect(fires.map((fire) => [fire.status, fire.reason])).toEqual([["started", null], ["skipped", "coalesced"]]);
    // Run now posts at once, also while paused.
    await service.disable(userId, routine.id);
    expect(await service.runNow(userId, routine.id)).toEqual({ channelId: channel.id });
    expect((await history(channel.id)).filter((row) => row.text === "Post the standup notes")).toHaveLength(2);
  });

  test("a group routine needs a member of the owner's open group", async () => {
    const { channel, bots: [writer] } = await channelWith("Writer");
    const outsider = await createBot(handle.db, { userId, name: "Outsider" });
    const service = createScheduleService(handle.db);
    const body = { name: "Standup", prompt: "Post", cron: "0 9 * * *", timezone: "UTC" };
    await expect(service.create(userId, { ...body, botId: outsider.id, channelId: channel.id })).rejects.toMatchObject({ code: "not_found" });
    const stranger = await seedActor(handle.db); strangers.push(stranger);
    const theirs = await createBot(handle.db, { userId: stranger, name: "Theirs" });
    await expect(service.create(stranger, { ...body, botId: theirs.id, channelId: channel.id })).rejects.toMatchObject({ code: "not_found" });
    expect((await call("PATCH", `/api/channels/${channel.id}`, { archived: true })).status).toBe(200);
    await expect(service.create(userId, { ...body, botId: writer!.id, channelId: channel.id })).rejects.toMatchObject({ code: "not_found" });
  });

  test("members manage the group's routines only in work a person started, never in a routine's run", async () => {
    vi.stubEnv("TOOL_POLICY_MODE", "always_allow");
    onTestFinished(() => { vi.unstubAllEnvs(); });
    const { channel, bots: [writer, reviewer] } = await channelWith("Writer", "Reviewer");
    const call1 = (id: string, name: string, args: unknown) => ({ id, name, arguments: JSON.stringify(args) });
    const { emulator, handlers } = await emulated([
      { response: { kind: "tool-calls", calls: [call1("create", "channel_create_routine", { name: "Review", instruction: "Review the drafts", memberAgentId: reviewer!.id, cron: "0 9 * * 1-5" })] } },
      { response: { kind: "tool-calls", calls: [call1("list", "channel_list_routines", {})] } },
      answer("Set up the routine."),
      { response: { kind: "tool-calls", calls: [call1("routine-create", "channel_create_routine", { name: "Spam", instruction: "Spam", cron: "* * * * *" })] } },
      answer("Could not."),
    ]);
    await complete(handlers, (await send(channel.id, `${mentionTag("Writer", writer!.id)} review the drafts every weekday morning`)).tasks[0]!);
    const routines = (await createScheduleService(handle.db).list(userId)).filter((row) => row.channelId === channel.id);
    expect(routines).toMatchObject([{ name: "Review", prompt: "Review the drafts", botId: reviewer!.id, cron: "0 9 * * 1-5", enabled: true }]);
    const listed = (emulator.requests[2]!.body as { messages: { role: string; content: unknown }[] }).messages.filter((message) => message.role === "tool").map((message) => JSON.stringify(message.content));
    expect(listed.some((text) => text.includes(routines[0]!.id))).toBe(true);
    // A routine's own run in the group cannot create routines.
    const fromRoutine = await handoffToChannel(handle.db, { userId, senderBotId: reviewer!.id, channelId: channel.id, text: "daily check", recipientAgentIds: [writer!.id], operationId: "handoff:routine-tools", rootInitiator: "routine" });
    if (fromRoutine.status !== "created") throw new Error(fromRoutine.status);
    await complete(handlers, await taskById(channel.id, fromRoutine.tasks[0]!.id));
    expect((await createScheduleService(handle.db).list(userId)).filter((row) => row.channelId === channel.id)).toHaveLength(1);
  });
});

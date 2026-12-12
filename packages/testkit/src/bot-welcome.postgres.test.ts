import { and, asc, eq } from "drizzle-orm";
import { afterAll, beforeAll, describe, expect, test } from "vitest";
import { backgroundJobKey, ThreadHistoryResponseSchema, type RunScope } from "@ownbot/contracts";
import { createBot, createDb, deleteUsersByIds, jobOutbox, messages, queueBotWelcome, runs, threads, type Db } from "@ownbot/db";
import { RunRegistry } from "@ownbot/runner/executor/run-registry.ts";
import { createRunWorker } from "@ownbot/runner/services/run-worker.ts";
import { framesOf } from "@ownbot/runner/executor/internal-runtime.ts";
import { createEchoRuntime } from "./echo-runtime.ts";
import { createApp } from "@ownbot/server";
import { asUser, seedActor } from "./harness.ts";

const REPLY = "Hi, I am Writer. What should we start with?";

describe.skipIf(process.env.VERIFY_DATABASE !== "1")("a new bot's welcome", () => {
  let handle: ReturnType<typeof createDb>;
  let db: Db;
  let app: ReturnType<typeof createApp>;
  let handlers: ReturnType<typeof createRunWorker>["handlers"];
  let cliOwnerId: string | undefined;
  const prompts: string[][] = [];
  const actors: string[] = [];

  beforeAll(() => {
    handle = createDb();
    db = handle.db;
    // Records the user messages the bot is given and replies REPLY (the echo runtime, fed REPLY).
    const echo = createEchoRuntime({ prefix: "" });
    const runtime = framesOf({
      ...echo,
      async run(input, events) {
        prompts.push(input.messages.filter((message) => message.role === "user").map((message) => message.text));
        await echo.run({ ...input, messages: [{ role: "user", text: REPLY }] } as typeof input, events);
      },
    });
    app = createApp({ db, durable: true, runtime });
    handlers = createRunWorker({
      db, runtime, cliRuntime: () => runtime, runs: new RunRegistry({ db }),
      cliOwner: async (actorId) => actorId === cliOwnerId,
      host: { start: async () => {}, stop: async () => {}, completion: Promise.resolve() },
    }).handlers;
  });

  afterAll(async () => {
    if (db) await deleteUsersByIds(db, actors);
    await handle?.close();
  });

  async function actor() {
    const userId = await seedActor(db);
    actors.push(userId);
    return userId;
  }

  const api = (userId: string, method: string, path: string, body?: unknown) => app.request(path, {
    method, headers: { ...asUser(userId), "content-type": "application/json" },
    ...(body === undefined ? {} : { body: JSON.stringify(body) }),
  });

  async function play(scope: RunScope) {
    const key = backgroundJobKey({ name: "run.continue", payload: scope });
    const [row] = await db.select().from(jobOutbox).where(and(eq(jobOutbox.userId, scope.userId), eq(jobOutbox.key, key)));
    await handlers["run.continue"](scope, { userId: scope.userId, key, revision: row!.revision });
  }

  async function runsOf(threadId: string) {
    return db.select().from(runs).where(eq(runs.threadId, threadId));
  }

  test("a CLI bot created with welcome greets in its main chat; the setup turn reaches the bot but no person", async () => {
    const userId = await actor();
    cliOwnerId = userId;
    const created = await api(userId, "POST", "/api/bots", { name: "Writer", description: "Drafts text", runtime: { kind: "cli", provider: "claude" }, welcome: true });
    expect(created.status).toBe(201);
    const { bot } = await created.json() as { bot: { id: string } };
    const inbox = await (await api(userId, "POST", `/api/bots/${bot.id}/threads/inbox`)).json() as { thread: { id: string } };
    const [run] = await runsOf(inbox.thread.id);
    expect(run).toMatchObject({ status: "queued", initiator: "person" });

    const before = prompts.length;
    await play({ userId, threadId: inbox.thread.id, runId: run!.id });
    const seen = prompts[before]!;
    expect(seen).toHaveLength(1);
    expect(seen[0]).toContain("This private setup is for your first interaction.");
    expect(seen[0]).toContain("Display name: Writer");
    expect(seen[0]).toMatch(/Role: Drafts text/);
    expect(seen[0]).toContain("AskUserQuestion");

    const rows = await db.select().from(messages).where(eq(messages.threadId, inbox.thread.id)).orderBy(asc(messages.createdAt));
    expect(rows.map((row) => row.role)).toEqual(["user", "assistant"]);
    expect(rows[0]!.content).toMatchObject({ setup: true });

    const history = ThreadHistoryResponseSchema.parse(await (await api(userId, "GET", `/api/threads/${inbox.thread.id}/messages`)).json());
    expect(history.messages.map((message) => [message.role, message.content, message.parentId])).toEqual([["assistant", REPLY, null]]);
    expect(history.headId).toBe(rows[1]!.id);

    const [thread] = await db.select().from(threads).where(eq(threads.id, inbox.thread.id));
    expect(thread!.title).toBe("Bot inbox");
    const listed = await (await api(userId, "GET", "/api/bots")).json() as { bots: { id: string; lastMessagePreview: string | null }[] };
    expect(listed.bots.find((entry) => entry.id === bot.id)!.lastMessagePreview).toBe(REPLY);
    const search = await (await api(userId, "GET", "/api/search?q=OwnBot")).json() as { results: unknown[] };
    expect(search.results).toEqual([]);
  });

  test("before the reply, the setup message alone is not shown and is not the preview", async () => {
    const userId = await actor();
    const bot = await createBot(db, { userId, name: "Quiet", runtimeKind: "cli", provider: "claude" });
    const scope = (await queueBotWelcome(db, { userId, botId: bot.id, text: "setup only" }))!;
    // Admitted without a reply: the user message is written, the runtime has not answered.
    await db.insert(messages).values({ id: "setup-1", threadId: scope.threadId, role: "user", content: { text: "setup only", setup: true } });
    await db.update(threads).set({ headMessageId: "setup-1" }).where(eq(threads.id, scope.threadId));
    const history = ThreadHistoryResponseSchema.parse(await (await api(userId, "GET", `/api/threads/${scope.threadId}/messages`)).json());
    expect(history.messages).toEqual([]);
    expect(history.headId).toBeNull();
  });

  test("no welcome without the flag, none twice, and none for another user's bot", async () => {
    const userId = await actor();
    const other = await actor();
    const created = await api(userId, "POST", "/api/bots", { name: "Plain", runtime: { kind: "cli", provider: "claude" } });
    const { bot } = await created.json() as { bot: { id: string } };
    const inbox = await (await api(userId, "POST", `/api/bots/${bot.id}/threads/inbox`)).json() as { thread: { id: string } };
    expect(await runsOf(inbox.thread.id)).toEqual([]);

    expect(await queueBotWelcome(db, { userId: other, botId: bot.id, text: "hi" })).toBeUndefined();
    expect(await queueBotWelcome(db, { userId, botId: bot.id, text: "hi" })).toMatchObject({ threadId: inbox.thread.id });
    expect(await queueBotWelcome(db, { userId, botId: bot.id, text: "hi" })).toBeUndefined();
    expect(await runsOf(inbox.thread.id)).toHaveLength(1);
  });

  test("a remote bot's welcome opens a new chat and asks for a plain greeting", async () => {
    const userId = await actor();
    const bot = await createBot(db, { userId, name: "Remote", runtimeKind: "agui_remote", runtimeEndpointUrl: "http://127.0.0.1:9/" });
    const scope = await queueBotWelcome(db, { userId, botId: bot.id, text: "greet" });
    const [thread] = await db.select().from(threads).where(eq(threads.id, scope!.threadId));
    expect(thread).toMatchObject({ botId: bot.id, title: null });
    expect(await runsOf(thread!.id)).toHaveLength(1);
  });
});

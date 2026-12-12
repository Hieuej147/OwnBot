import { afterAll, afterEach, beforeAll, beforeEach, describe, expect, test, vi } from "vitest";
import { countMessages, deleteUsersByIds, loadMessages } from "@ownbot/db";
import { messageText } from "@ownbot/runner/executor/run-executor.ts";
import { createBotAgent } from "../../../apps/web/src/lib/chat/bot-agent.js";
import { createThreadListAdapter } from "../../../apps/web/src/lib/threads/thread-list-adapter.js";
import { type RecordedRequest, actAs, routeFetchToApp } from "./app-fetch.ts";
import { type AgentHarness, createAgentHarness, seedActor, asUser } from "./harness.ts";

const enabled = process.env.VERIFY_DATABASE === "1";

// The id assistant-ui's AG-UI runtime generates (base36, not a uuid).
const ASSISTANT_UI_RUN_ID = "SxsYtkc";

function userMessage(text: string): { id: string; role: "user"; content: string } {
  return { id: crypto.randomUUID(), role: "user", content: text };
}

describe.skipIf(!enabled)("bot agent: a real HttpAgent against the real server", () => {
  let harness: AgentHarness;
  let requests: RecordedRequest[];
  const actors: string[] = [];

  beforeAll(() => {
    harness = createAgentHarness();
  });

  beforeEach(() => {
    requests = routeFetchToApp(harness.app);
  });

  afterEach(() => {
    vi.unstubAllGlobals();
    vi.unstubAllEnvs();
  });

  afterAll(async () => {
    if (!harness) return;
    await deleteUsersByIds(harness.db, actors);
    await harness.handle.close();
  });

  async function makeActor(): Promise<string> {
    const id = await seedActor(harness.db);
    actors.push(id);
    return id;
  }

  async function makeBot(userId: string, name: string): Promise<string> {
    const response = await harness.app.request("/api/bots", {
      method: "POST",
      headers: { "content-type": "application/json", ...asUser(userId) },
      body: JSON.stringify({ name }),
    });
    expect(response.status).toBe(201);
    return ((await response.json()) as { bot: { id: string } }).bot.id;
  }

  /**
   * A new chat the way the runtime drives it: the thread is created by the first
   * resolveThreadId() call, and the same id is returned from then on.
   */
  function newChat(botId: string) {
    const adapter = createThreadListAdapter(botId);
    let thread: Promise<string> | undefined;
    const resolveThreadId = vi.fn(() => (thread ??= adapter.initialize("__LOCALID_1").then((r) => r.remoteId)));
    const agent = createBotAgent({ botId, resolveThreadId });
    // assistant-ui sets a placeholder id on the agent; it is not the server's.
    agent.threadId = "main";
    return { agent, resolveThreadId };
  }

  async function transcript(userId: string, threadId: string): Promise<string[]> {
    const rows = await loadMessages(harness.db, { threadId, userId });
    return rows.map((row) => `${row.role}: ${messageText(row.content)}`);
  }

  test("the first message creates the thread under the agent's bot and the run lands in it", async () => {
    const userId = await makeActor();
    actAs(userId);
    const botX = await makeBot(userId, "X");
    const botY = await makeBot(userId, "Y");
    const { agent, resolveThreadId } = newChat(botX);
    agent.messages = [userMessage("hello")];

    const result = await agent.runAgent({ runId: ASSISTANT_UI_RUN_ID });

    expect(resolveThreadId).toHaveBeenCalledTimes(1);
    const listedX = (await createThreadListAdapter(botX).list()).threads;
    expect(listedX).toHaveLength(1);
    const threadId = listedX[0]!.remoteId;
    expect(threadId).not.toBe("main");
    expect(await transcript(userId, threadId)).toEqual(["user: hello", "assistant: Echo: hello"]);
    expect(result.newMessages.map((message) => message.role)).toEqual(["assistant"]);
    expect((await createThreadListAdapter(botY).list()).threads).toEqual([]);
  });

  test("a second message stays in the same thread", async () => {
    const userId = await makeActor();
    actAs(userId);
    const botX = await makeBot(userId, "X");
    const { agent, resolveThreadId } = newChat(botX);
    agent.messages = [userMessage("one")];
    await agent.runAgent({ runId: ASSISTANT_UI_RUN_ID });
    agent.messages = [...agent.messages, userMessage("two")];

    await agent.runAgent({ runId: crypto.randomUUID() });

    const listed = (await createThreadListAdapter(botX).list()).threads;
    expect(listed).toHaveLength(1);
    expect(resolveThreadId).toHaveBeenCalledTimes(2);
    expect(await transcript(userId, listed[0]!.remoteId)).toEqual([
      "user: one",
      "assistant: Echo: one",
      "user: two",
      "assistant: Echo: two",
    ]);
  });

  test("agents of different chats and bots keep their messages apart", async () => {
    const userId = await makeActor();
    actAs(userId);
    const botX = await makeBot(userId, "X");
    const botY = await makeBot(userId, "Y");
    const chatOne = newChat(botX);
    const chatTwo = newChat(botX);
    const chatOnY = newChat(botY);
    chatOne.agent.messages = [userMessage("alpha")];
    chatTwo.agent.messages = [userMessage("beta")];
    chatOnY.agent.messages = [userMessage("gamma")];

    await chatOne.agent.runAgent({ runId: ASSISTANT_UI_RUN_ID });
    await chatTwo.agent.runAgent({ runId: ASSISTANT_UI_RUN_ID });
    await chatOnY.agent.runAgent({ runId: ASSISTANT_UI_RUN_ID });

    const onX = (await createThreadListAdapter(botX).list()).threads.map((t) => t.remoteId);
    const onY = (await createThreadListAdapter(botY).list()).threads.map((t) => t.remoteId);
    expect(onX).toHaveLength(2);
    expect(onY).toHaveLength(1);
    const transcripts = await Promise.all(onX.map((id) => transcript(userId, id)));
    expect(transcripts.map((lines) => lines[0]).sort()).toEqual(["user: alpha", "user: beta"]);
    for (const lines of transcripts) expect(lines).toHaveLength(2);
    expect(await transcript(userId, onY[0]!)).toEqual(["user: gamma", "assistant: Echo: gamma"]);
  });

  test("an agent cannot run in a thread of another bot: the server refuses and nothing is written", async () => {
    const userId = await makeActor();
    actAs(userId);
    const botX = await makeBot(userId, "X");
    const botY = await makeBot(userId, "Y");
    const onX = (await createThreadListAdapter(botX).initialize("a")).remoteId;
    const agentOfY = createBotAgent({ botId: botY, resolveThreadId: async () => onX });
    agentOfY.messages = [userMessage("wrong bot")];

    await expect(agentOfY.runAgent({ runId: ASSISTANT_UI_RUN_ID })).rejects.toThrow();

    expect(await countMessages(harness.db, { threadId: onX })).toBe(0);
  });

  test("when the thread cannot be created, no run is sent", async () => {
    const userId = await makeActor();
    actAs(userId);
    const agent = createBotAgent({
      botId: crypto.randomUUID(),
      resolveThreadId: () => createThreadListAdapter(crypto.randomUUID()).initialize("a").then((r) => r.remoteId),
    });
    agent.messages = [userMessage("hello")];

    await expect(agent.runAgent({ runId: ASSISTANT_UI_RUN_ID })).rejects.toThrow(/404/);

    expect(requests.some((request) => request.path.startsWith("/api/agents/"))).toBe(false);
  });

  test("the run request is authenticated like every other request: by the session, never a user header", async () => {
    const userId = await makeActor();
    actAs(userId);
    const botX = await makeBot(userId, "X");
    const { agent } = newChat(botX);
    agent.messages = [userMessage("hello")];

    await agent.runAgent({ runId: ASSISTANT_UI_RUN_ID });

    const runRequest = requests.find((request) => request.path === `/api/agents/${botX}/runs`);
    expect(runRequest).toMatchObject({ method: "POST" });
    expect(requests.every((request) => request.credentials === "same-origin" && !request.sentUserHeader)).toBe(true);
  });
});

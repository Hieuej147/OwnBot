import { afterAll, beforeAll, describe, expect, test } from "vitest";
import {
  type AgentHarness,
  createAgentHarness,
  getMessages,
  postRun,
  readSseEvents,
  runBody,
  seedActor,
} from "@ownbot/testkit";
import { countMessages, deleteUsersByIds, loadMessages } from "@ownbot/db";
import { CLIENT_SAFE_EVENT_TYPES } from "@ownbot/runner/agui/mapper.ts";
import { messageText } from "@ownbot/runner/executor/run-executor.ts";

const enabled = process.env.VERIFY_DATABASE === "1";

describe.skipIf(!enabled)("server ag-ui conformance", () => {
  let harness: AgentHarness;
  const actors: string[] = [];

  beforeAll(() => {
    harness = createAgentHarness();
  });

  afterAll(async () => {
    if (!harness) return;
    if (actors.length > 0) {
      await deleteUsersByIds(harness.db, actors);
    }
    await harness.handle.close();
  });

  async function makeActor(): Promise<string> {
    const id = await seedActor(harness.db);
    actors.push(id);
    return id;
  }

  test("streams RUN_STARTED..RUN_FINISHED and persists each message once", async () => {
    const userId = await makeActor();
    const threadId = crypto.randomUUID();
    const runId = crypto.randomUUID();
    const userMessageId = crypto.randomUUID();

    const response = await postRun(harness.app, {
      userId,
      body: runBody({
        threadId,
        runId,
        messages: [{ id: userMessageId, role: "user", content: "hello" }],
      }),
    });

    expect(response.status).toBe(200);
    expect(response.headers.get("content-type")).toBe("text/event-stream");

    const events = await readSseEvents(response);
    const types = events.map((event) => event.type);

    expect(types[0]).toBe("RUN_STARTED");
    expect(types.at(-1)).toBe("RUN_FINISHED");
    expect(types).toContain("TEXT_MESSAGE_START");
    expect(types).toContain("TEXT_MESSAGE_CONTENT");
    expect(types).toContain("TEXT_MESSAGE_END");
    for (const type of types) {
      expect(CLIENT_SAFE_EVENT_TYPES.has(type)).toBe(true);
    }

    const started = events[0] as unknown as { threadId: string; runId: string };
    expect(started.threadId).toBe(threadId);
    expect(started.runId).toBe(runId);

    expect(await countMessages(harness.db, { threadId })).toBe(2);
    const rows = await loadMessages(harness.db, { threadId, userId });
    expect(rows.filter((row) => row.id === userMessageId)).toHaveLength(1);
    const assistant = rows.find((row) => row.role === "assistant");
    expect(assistant).toBeDefined();
    expect(messageText(assistant!.content)).toBe("Echo: hello");
  });

  test("replaying or editing history never duplicates or rewrites the user row", async () => {
    const userId = await makeActor();
    const threadId = crypto.randomUUID();
    const userMessageId = crypto.randomUUID();

    const first = runBody({
      threadId,
      messages: [{ id: userMessageId, role: "user", content: "hello" }],
    });
    const replay = runBody({
      threadId,
      messages: [{ id: userMessageId, role: "user", content: "hello" }],
    });
    const edited = runBody({
      threadId,
      messages: [{ id: userMessageId, role: "user", content: "hacked" }],
    });

    await readSseEvents(await postRun(harness.app, { userId, body: first }));
    await readSseEvents(await postRun(harness.app, { userId, body: replay }));
    await readSseEvents(await postRun(harness.app, { userId, body: edited }));

    const rows = await loadMessages(harness.db, { threadId, userId });
    const userRows = rows.filter((row) => row.id === userMessageId);
    expect(userRows).toHaveLength(1);
    expect(messageText(userRows[0]!.content)).toBe("hello");
  });

  test("drops client-supplied assistant/tool messages", async () => {
    const userId = await makeActor();
    const threadId = crypto.randomUUID();
    const fakeAssistantId = crypto.randomUUID();
    const userMessageId = crypto.randomUUID();

    await readSseEvents(
      await postRun(harness.app, {
        userId,
        body: runBody({
          threadId,
          messages: [
            { id: fakeAssistantId, role: "assistant", content: "i am fake" },
            { id: userMessageId, role: "user", content: "real" },
          ],
        }),
      }),
    );

    const rows = await loadMessages(harness.db, { threadId, userId });
    expect(rows.some((row) => row.id === fakeAssistantId)).toBe(false);
    expect(rows.filter((row) => row.role === "assistant")).toHaveLength(1);
    expect(rows.filter((row) => row.id === userMessageId)).toHaveLength(1);
  });

  test("user B cannot read or run on user A's thread", async () => {
    const userA = await makeActor();
    const userB = await makeActor();
    const threadId = crypto.randomUUID();
    const userMessageId = crypto.randomUUID();

    await readSseEvents(
      await postRun(harness.app, {
        userId: userA,
        body: runBody({
          threadId,
          messages: [{ id: userMessageId, role: "user", content: "top secret" }],
        }),
      }),
    );

    const asUserB = await getMessages(harness.app, { userId: userB, threadId });
    expect(asUserB.status).toBe(404);

    const runAsUserB = await postRun(harness.app, {
      userId: userB,
      body: runBody({
        threadId,
        messages: [{ id: crypto.randomUUID(), role: "user", content: "intrude" }],
      }),
    });
    expect(runAsUserB.status).toBe(404);

    const asUserA = await getMessages(harness.app, { userId: userA, threadId });
    expect(asUserA.status).toBe(200);
  });
});

import { beforeAll, afterAll, describe, expect, test } from "vitest";
import { HttpAgent, verifyEvents } from "@ag-ui/client";
import { from, toArray } from "rxjs";
import type { BaseEvent } from "@ag-ui/core";
import type { Message } from "@ag-ui/core";
import {
  type AgentHarness,
  createAgentHarness,
  seededBotId,
  seedActor,
  asUser,
} from "./harness.ts";
import { scriptTurns } from "../fixtures/scripted-turns.ts";
import { createAgUiMapper } from "@ownbot/runner/agui/mapper.ts";
import { framesOf } from "@ownbot/runner/executor/internal-runtime.ts";
import { countMessages, deleteUsersByIds, loadMessages } from "@ownbot/db";

const enabled = process.env.VERIFY_DATABASE === "1";

describe.skipIf(!enabled)("ag-ui client 0.0.59 conformance", () => {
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

  test("verifyEvents accepts mapper output for success and failure branches", async () => {
    const mapper = createAgUiMapper();
    const threadId = crypto.randomUUID();
    const runId = crypto.randomUUID();
    const userMessageId = crypto.randomUUID();
    const assistantMessageId = crypto.randomUUID();

    const successEvents: BaseEvent[] = [
      ...mapper.map({
        type: "run.started",
        payload: { threadId, runId },
      }),
      ...mapper.map({
        type: "thread.message.created",
        payload: { messageId: userMessageId, role: "user", threadId, runId },
      }),
      ...mapper.map({
        type: "thread.message.created",
        payload: { messageId: assistantMessageId, role: "assistant", threadId, runId },
      }),
      ...mapper.map({
        type: "thread.progress",
        payload: { messageId: assistantMessageId, delta: "Echo: hello", threadId, runId },
      }),
      ...mapper.map({
        type: "run.completed",
        payload: { threadId, runId },
      }),
    ];

    const verified = await from(successEvents).pipe(verifyEvents(), toArray()).toPromise() as BaseEvent[];
    expect(verified.length).toBe(successEvents.length);
    expect(verified[0]?.type).toBe("RUN_STARTED");
    expect(verified.at(-1)?.type).toBe("RUN_FINISHED");

    const failureEvents: BaseEvent[] = [
      ...mapper.map({
        type: "run.started",
        payload: { threadId, runId },
      }),
      ...mapper.map({
        type: "run.failed",
        payload: { threadId, runId, message: "boom" },
      }),
    ];

    const verifiedFailure = await from(failureEvents).pipe(verifyEvents(), toArray()).toPromise() as BaseEvent[];
    expect(verifiedFailure.length).toBe(2);
    expect(verifiedFailure.at(-1)?.type).toBe("RUN_ERROR");
  });

  test("HttpAgent accepts server event stream and persists each message once", async () => {
    const userId = await makeActor();
    const threadId = crypto.randomUUID();
    const runId = crypto.randomUUID();
    const userMessageId = crypto.randomUUID();

    const fetchFn = (input: string | URL | Request, init?: RequestInit) =>
      Promise.resolve(
        harness.app.request(input as string, {
          ...init,
          headers: { ...init?.headers, ...asUser(userId) },
        }),
      );
    const initialMessages: Message[] = [
      { id: userMessageId, role: "user", content: "hello" },
    ];
    const agent = new HttpAgent({
      url: `/api/agents/${await seededBotId(harness.app, userId)}/runs`,
      threadId,
      initialMessages,
      fetch: fetchFn,
    });

    const result = await agent.runAgent({ runId });

    expect(result.newMessages.length).toBeGreaterThanOrEqual(1);
    const assistant = result.newMessages.find((m: { role: string }) => m.role === "assistant");
    expect(assistant).toBeDefined();
    expect(assistant!.content).toContain("hello");

    const rows = await loadMessages(harness.db, { threadId, userId });
    expect(await countMessages(harness.db, { threadId })).toBe(2);
    expect(rows.filter((r) => r.id === userMessageId)).toHaveLength(1);
    expect(rows.filter((r) => r.role === "assistant")).toHaveLength(1);
  });

  test("HttpAgent accepts the LLM runtime stream and delivers the reply as an assistant message", async () => {
    // The browser reads the run through HttpAgent, which verifies the event order: text content
    // is only legal between TEXT_MESSAGE_START and TEXT_MESSAGE_END.
    const emulator = scriptTurns([
      { response: { kind: "stream", chunks: ["Avast", " ye!"] } },
    ]);
    const llm = createAgentHarness({
      runtime: framesOf(emulator.runtime({ model: "emulator",
        timeoutMs: 5000, })),
    });
    try {
      const userId = await makeActor();
      const threadId = crypto.randomUUID();
      const seen: string[] = [];
      const agent = new HttpAgent({
        url: `/api/agents/${await seededBotId(llm.app, userId)}/runs`,
        threadId,
        initialMessages: [{ id: crypto.randomUUID(), role: "user", content: "sing" }],
        fetch: (input: string | URL | Request, init?: RequestInit) =>
          Promise.resolve(
            llm.app.request(input as string, {
              ...init,
              headers: { ...init?.headers, ...asUser(userId) },
            }),
          ),
      });

      const result = await agent.runAgent(
        { runId: crypto.randomUUID() },
        { onEvent: ({ event }) => void seen.push(event.type) },
      );

      expect(seen).toEqual([
        "RUN_STARTED",
        "TEXT_MESSAGE_START",
        "TEXT_MESSAGE_CONTENT",
        "TEXT_MESSAGE_CONTENT",
        "TEXT_MESSAGE_END",
        "RUN_FINISHED",
      ]);
      const assistant = result.newMessages.filter((m: { role: string }) => m.role === "assistant");
      expect(assistant).toHaveLength(1);
      expect(assistant[0]!.content).toBe("Avast ye!");

      // What the client rendered is what a reload shows, under the same message id.
      const rows = await loadMessages(llm.db, { threadId, userId });
      const stored = rows.filter((row) => row.role === "assistant");
      expect(stored).toHaveLength(1);
      expect(stored[0]).toMatchObject({ id: assistant[0]!.id, content: { text: "Avast ye!" } });
    } finally {
      await llm.handle.close();
      await emulator.stop();
    }
  });

  test("HttpAgent accepts RUN_ERROR when server fails mid-run", async () => {
    const userId = await makeActor();
    const threadId = crypto.randomUUID();
    const runId = crypto.randomUUID();
    const userMessageId = crypto.randomUUID();

    const originalRun = harness.app.request.bind(harness.app);
    const failingApp = {
      request: (input: string | URL | Request, init?: RequestInit) => {
        if (
          typeof input === "string" &&
          input.includes("/api/agents/") &&
          init?.method === "POST"
        ) {
          const body = JSON.parse(init.body as string);
          if (body.runId === runId) {
            const sseBody =
              `data: {"type":"RUN_STARTED","threadId":"${threadId}","runId":"${runId}"}\n\n` +
              `data: {"type":"RUN_ERROR","message":"boom","code":"internal"}\n\n`;
            return Promise.resolve(
              new Response(sseBody, {
                status: 200,
                headers: { "content-type": "text/event-stream" },
              }),
            );
          }
        }
        return Promise.resolve(originalRun(input as string, init));
      },
    };

    const fetchFn = (input: string | URL | Request, init?: RequestInit) =>
      failingApp.request(input, {
        ...init,
        headers: { ...init?.headers, ...asUser(userId) },
      });
    const initialMessages: Message[] = [
      { id: userMessageId, role: "user", content: "hello" },
    ];
    const agent = new HttpAgent({
      url: `/api/agents/${await seededBotId(harness.app, userId)}/runs`,
      threadId,
      initialMessages,
      fetch: fetchFn,
    });

    const result = await agent.runAgent({ runId });

    expect(result.newMessages.length).toBe(0);
    const rows = await loadMessages(harness.db, { threadId, userId });
    expect(rows.length).toBe(0);
  });
});

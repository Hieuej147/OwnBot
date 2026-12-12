import { afterAll, beforeAll, expect, test } from "vitest";
import { COMPUTER_ACTIVITY_LIMIT, PROVIDER_ACTIVITY_TOOL, SANDBOX_COMMAND_ACTIVITY } from "@ownbot/contracts";
import { createDb, type DatabaseHandle } from "./client.ts";
import { createBot } from "./repos/bots.ts";
import { listComputerCommandEvents } from "./repos/events.ts";
import { createThread } from "./repos/threads.ts";
import { deleteUsersByIds } from "./repos/users.ts";
import { events, threads, users } from "./schema.ts";

const enabled = process.env.VERIFY_DATABASE === "1";
const userId = crypto.randomUUID();
const otherUserId = crypto.randomUUID();
let handle: DatabaseHandle;

beforeAll(async () => {
  if (!enabled) return;
  handle = createDb();
  await handle.db.insert(users).values([
    { id: userId, email: `${userId}@example.com` },
    { id: otherUserId, email: `${otherUserId}@example.com` },
  ]);
});

afterAll(async () => {
  if (!handle) return;
  await deleteUsersByIds(handle.db, [otherUserId]);
  await deleteUsersByIds(handle.db, [userId]);
  await handle.close();
});

test.skipIf(!enabled)("lists bounded computer commands from the user's bot and keeps their frames in sequence", async () => {
  const { db } = handle;
  const bot = await createBot(db, { userId, name: "Computer bot" });
  const otherBot = await createBot(db, { userId, name: "Other bot" });
  const thread = await createThread(db, { userId, botId: bot.id, title: "Commands" });
  const otherThread = await createThread(db, { userId, botId: otherBot.id, title: "Other commands" });
  const [otherUserThread] = await db.insert(threads).values({
    userId: otherUserId, botId: bot.id, title: "Private commands", titleSource: "user",
  }).returning({ id: threads.id });
  const runId = crypto.randomUUID();
  const frames = (toolCallId: string, toolCallName = "run_command", delta = '{"command":"pwd"}', error?: string):
    Array<{ type: string; payload: object }> => [
    { type: "TOOL_CALL_START", payload: { toolCallId, toolCallName } },
    { type: "TOOL_CALL_ARGS", payload: { toolCallId, delta } },
    { type: "TOOL_CALL_END", payload: { toolCallId } },
    { type: "TOOL_CALL_RESULT", payload: { toolCallId, content: "sample", ...(error ? { metadata: { ownbot: { error } } } : {}) } },
  ];
  const host = frames("host");
  host.splice(3, 0, {
    type: "ACTIVITY_SNAPSHOT", payload: { activityType: SANDBOX_COMMAND_ACTIVITY, messageId: "activity",
      content: { toolCallId: "host", status: "running", chunks: [] } },
  });
  const rows = [
    ...Array.from({ length: COMPUTER_ACTIVITY_LIMIT }, (_, i) => frames(`cli-${i}`)).flat(),
    ...frames("observed", PROVIDER_ACTIVITY_TOOL, '{"tool":"Bash","input":{"command":"ls"}}'),
    ...frames("read", PROVIDER_ACTIVITY_TOOL, '{"tool":"Read","input":{"path":"notes.txt"}}'),
    ...frames("provisional", PROVIDER_ACTIVITY_TOOL, '{"tool":"Bash","input":{"command":"pwd"}}', "provider_permission_requested"),
    ...host,
  ];
  await db.insert(events).values([thread, otherThread, otherUserThread!].flatMap(({ id }) =>
    (id === thread.id ? rows : frames(id)).map((row, index) => ({
      ...row, threadId: id, runId, seq: index + 1, createdAt: new Date(index),
    }))));

  const result = await listComputerCommandEvents(db, { userId, botId: bot.id });
  expect(result.every((row) => row.threadId === thread.id)).toBe(true);
  expect(result.map((row) => row.seq)).toEqual([...new Set(result.map((row) => row.seq))].sort((a, b) => a - b));
  const starts = result.filter((row) => row.type === "TOOL_CALL_START").map((row) => row.payload);
  expect(starts).toHaveLength(COMPUTER_ACTIVITY_LIMIT);
  expect(starts).toContainEqual({ toolCallId: "host", toolCallName: "run_command" });
  expect(starts).toContainEqual({ toolCallId: "observed", toolCallName: PROVIDER_ACTIVITY_TOOL });
  expect(starts).not.toContainEqual({ toolCallId: "provisional", toolCallName: PROVIDER_ACTIVITY_TOOL });
  expect(result.filter((row) => row.type === "ACTIVITY_SNAPSHOT")).toHaveLength(1);
});

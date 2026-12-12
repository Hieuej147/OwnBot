import { afterEach, beforeEach, expect, test, vi } from "vitest";
import { getChannelTask, listChannelMessages, listChannels, listOpenChannelTasks, sendChannelMessage, stopChannelTask, updateChannel } from "./channels.ts";

const CHANNEL = "11111111-1111-4111-8111-111111111111";
const BOT = "22222222-2222-4222-8222-222222222222";
const USER = "33333333-3333-4333-8333-333333333333";
const request = { id: "44444444-4444-4444-8444-444444444444", seq: 1, author: { kind: "person", userId: USER, name: "Owner" }, text: "Do it", kind: "message", replyToMessageId: null, tasks: [], routing: "addressed", createdAt: "2026-11-19T00:00:00.000Z" };
const task = {
  id: "55555555-5555-4555-8555-555555555555", channelId: CHANNEL, recipientBotId: BOT, operationId: "op-1", status: "queued", discardReason: null,
  request, resultMessageId: null, executionThreadId: null, runId: null, kind: "request", parentTaskId: null, requestedByBotId: null, waitingForPerson: false, createdAt: request.createdAt, updatedAt: request.createdAt,
};
let answer: unknown;
const fetchMock = vi.fn(async (_input: RequestInfo | URL, _init?: RequestInit) => new Response(JSON.stringify(answer)));
beforeEach(() => vi.stubGlobal("fetch", fetchMock));
afterEach(() => { fetchMock.mockClear(); vi.unstubAllGlobals(); });
const sent = () => { const [url, init] = fetchMock.mock.calls.at(-1)!; return { url: String(url), method: init?.method ?? "GET", body: init?.body ? JSON.parse(String(init.body)) : undefined }; };

test("the composer sends text, operation id and reply to /send; settings and Stop go to their endpoints", async () => {
  answer = { message: request, tasks: [task] };
  await sendChannelMessage(CHANNEL, { text: "Do it", operationId: "op-1", replyToMessageId: null });
  expect(sent()).toEqual({ url: `/api/channels/${CHANNEL}/send`, method: "POST", body: { text: "Do it", operationId: "op-1", replyToMessageId: null } });
  answer = { id: CHANNEL, name: "Team", members: [], instructions: "", leadBotId: BOT, archivedAt: null, createdAt: request.createdAt, updatedAt: request.createdAt };
  await updateChannel(CHANNEL, { leadBotId: BOT });
  expect(sent()).toEqual({ url: `/api/channels/${CHANNEL}`, method: "PATCH", body: { leadBotId: BOT } });
  answer = task;
  await stopChannelTask(CHANNEL, task.id);
  expect(sent()).toMatchObject({ url: `/api/channels/${CHANNEL}/tasks/${task.id}/stop`, method: "POST" });
  answer = { channels: [], nextCursor: null };
  await listChannels(undefined, true);
  expect(sent().url).toBe("/api/channels?archived=true");
});

test("history pages, one task and the open tasks are read with the contract schemas", async () => {
  answer = { messages: [request], olderCursor: null };
  expect((await listChannelMessages(CHANNEL, 51)).messages[0]!.author).toEqual(request.author);
  expect(sent().url).toBe(`/api/channels/${CHANNEL}/messages?before=51`);
  answer = task;
  expect((await getChannelTask(CHANNEL, task.id)).status).toBe("queued");
  expect(sent().url).toBe(`/api/channels/${CHANNEL}/tasks/${task.id}`);
  answer = { tasks: [task], more: false };
  expect((await listOpenChannelTasks(CHANNEL)).tasks).toHaveLength(1);
  expect(sent().url).toBe(`/api/channels/${CHANNEL}/tasks?state=open`);
  answer = { tasks: [{ ...task, author: "forged" }], more: false };
  await expect(listOpenChannelTasks(CHANNEL)).rejects.toThrow();
});

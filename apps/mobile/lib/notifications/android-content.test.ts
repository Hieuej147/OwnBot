import { expect, test, vi } from "vitest";
import type { HostRequest } from "../api/host";
import { createSavedChats } from "../saved/saved-chats";
import { resolveAndroidContent } from "./android-content";

const at = "2026-12-22T12:00:00Z";
const origin = "https://ownbot.example";
const threadId = "11111111-1111-4111-8111-111111111111";
const botId = "22222222-2222-4222-8222-222222222222";
const userId = "33333333-3333-4333-8333-333333333333";
const runId = "44444444-4444-4444-8444-444444444444";
const thread = { id: threadId, botId, title: "Sample", createdAt: at, updatedAt: at, archivedAt: null, unread: true };
const push = { kind: "reply" as const, threadId, subjectId: runId };
const stored = JSON.stringify({ origin, key: `obd_${"a".repeat(43)}`,
  me: { user: { id: userId, email: "person@example.com", name: null, role: "owner" } } });

function fixture(onHistory = () => {}) {
  const controller = new AbortController();
  const files = new Map<string, Uint8Array>();
  const saved = createSavedChats({
    list: () => [...files].map(([name, bytes]) => ({ name, size: bytes.length })),
    read: async (name) => new TextDecoder().decode(files.get(name)),
    write: async (name, bytes, signal) => { if (!signal.aborted) files.set(name, bytes); },
    rename: (from, to) => { files.set(to, files.get(from)!); files.delete(from); },
    remove: (name) => { files.delete(name); },
  }, controller.signal);
  const transport = vi.fn<HostRequest>(async (url) => {
    const path = new URL(url).pathname;
    if (path === `/api/threads/${threadId}`) return Response.json({ thread });
    if (path === "/api/bots") return Response.json({ bots: [{
      id: botId, name: "Writer", description: "", instructions: "", color: "blue", avatar: null,
      modelId: null, thinkingLevel: null, reasoningDisplay: "off", busyMessageMode: null,
      runtime: { kind: "agui_remote", endpointUrl: "https://agent.example" },
      pinned: false, position: 0, memoryLimit: 64, memoryReviewInterval: 0,
      archivedAt: null, createdAt: at, updatedAt: at, lastActivityAt: null, lastMessagePreview: null,
      pendingApprovals: 0, activity: { running: null, lastFailure: null, chats: [] },
    }] });
    if (path === `/api/threads/${threadId}/messages`) {
      onHistory();
      return Response.json({ headId: "answer", messages: [{
        id: "answer", parentId: null, role: "assistant", content: "**New reply**", runId, createdAt: at, reactions: [],
      }] });
    }
    throw new Error("Unexpected request.");
  });
  const options = {
    readSession: vi.fn(async (): Promise<string | null> => stored),
    registered: vi.fn(async () => true),
    transport, development: false, savedChatsFor: vi.fn(() => saved),
  };
  return { signal: controller.signal, saved, options, transport };
}

test("saves the history used for the Android notification in the signed-in cache", async () => {
  const { signal, saved, options, transport } = fixture();
  expect(await resolveAndroidContent(push, signal, options)).toEqual({ title: "Writer", body: "New reply" });
  expect(options.savedChatsFor).toHaveBeenCalledWith(origin, userId, signal);
  expect((await saved.readChat(threadId))?.history.messages[0]?.content).toBe("**New reply**");
  expect(transport).toHaveBeenCalledTimes(3);
  expect(transport.mock.calls.every(([, init]) => init?.signal === signal)).toBe(true);
});

test("skips the cache write when registration changes during the history request", async () => {
  let registered = true;
  const { signal, saved, options } = fixture(() => { registered = false; });
  options.registered.mockImplementation(async () => registered);
  await resolveAndroidContent(push, signal, options);
  expect(await saved.readChat(threadId)).toBeUndefined();
});

test("skips the cache write when the stored session disappears", async () => {
  const { signal, saved, options, transport } = fixture();
  options.readSession.mockResolvedValue(null);
  await resolveAndroidContent(push, signal, options);
  expect(transport).not.toHaveBeenCalled();
  expect(await saved.readChat(threadId)).toBeUndefined();
});

test("waiting alerts do not fetch or save chat history", async () => {
  const { signal, saved, options, transport } = fixture();
  await resolveAndroidContent({ ...push, kind: "waiting" }, signal, options);
  expect(transport.mock.calls.map(([url]) => new URL(url).pathname)).toEqual([`/api/threads/${threadId}`, "/api/bots"]);
  expect(await saved.readChat(threadId)).toBeUndefined();
});

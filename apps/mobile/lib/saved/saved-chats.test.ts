/// <reference lib="es2024.promise" />

import type { ThreadHistoryMessage, ThreadRecord } from "@ownbot/contracts";
import { expect, test } from "vitest";
import { createSavedChats, createSavedQueue, type SavedFiles } from "./saved-chats";

const uuid = (number: number) => `00000000-0000-4000-8000-${number.toString().padStart(12, "0")}`;
const at = "2026-10-01T00:00:00.000Z";
const thread = (number: number): ThreadRecord => ({ id: uuid(number), botId: uuid(0), title: null, createdAt: at, updatedAt: at, archivedAt: null, unread: false });
const message = (number: number, content = "A sample"): ThreadHistoryMessage => ({
  id: `message-${number}`, parentId: number > 0 ? `message-${number - 1}` : null,
  role: number % 2 ? "assistant" : "user", content, reactions: [], createdAt: at,
});

function storage() {
  const files = new Map<string, Uint8Array>();
  const backend: SavedFiles = {
    list: () => [...files].map(([name, bytes]) => ({ name, size: bytes.length })),
    read: async (name) => new TextDecoder().decode(files.get(name)),
    write: async (name, bytes, signal) => { if (!signal.aborted) files.set(name, bytes); },
    rename: (from, to) => { const bytes = files.get(from)!; files.delete(from); files.set(to, bytes); },
    remove: (name) => { files.delete(name); },
  };
  const corrupt = (name: string, value = "{") => files.set(name, new TextEncoder().encode(value));
  return { files, backend, corrupt };
}

test("keeps the last 100 messages on the current branch and omits in-flight text", async () => {
  const { backend } = storage();
  const cache = createSavedChats(backend, new AbortController().signal);
  const messages = Array.from({ length: 103 }, (_, number) => message(number));
  messages.push({ ...message(103), runId: uuid(80) });
  await cache.writeChat(thread(1), { messages, headId: "message-103", activeRun: { runId: uuid(80), startSeq: 10 } });
  const saved = await cache.readChat(thread(1).id);
  expect(saved?.history.messages).toHaveLength(100);
  expect(saved?.history.messages[0]).toMatchObject({ id: "message-3", parentId: null });
  expect(saved?.history.headId).toBe("message-102");
  expect(saved?.history.messages.some((row) => row.runId === uuid(80))).toBe(false);
});

test("shows a saved chat synchronously, from memory or from disk, so an opened chat draws without a skeleton", async () => {
  const { files, backend } = storage();
  const chats = createSavedChats(backend, new AbortController().signal);
  expect(chats.peekChat(thread(1).id)).toBeUndefined();
  await chats.writeChat(thread(1), { messages: [message(0)], headId: "message-0" });
  expect(chats.peekChat(thread(1).id)?.history.messages.map((row) => row.id)).toEqual(["message-0"]);

  // A new app start has no memory copy and reads the newest file directly.
  const restarted = createSavedChats({ ...backend, readSync: (name) => new TextDecoder().decode(files.get(name)) }, new AbortController().signal);
  expect(restarted.peekChat(thread(1).id)?.thread.id).toBe(thread(1).id);
  await restarted.removeChat(thread(1).id);
  expect(restarted.peekChat(thread(1).id)).toBeUndefined();
});

test("stores the start of a running reply for the next app start, and forgets it with the run or the chat", async () => {
  const { files, backend } = storage();
  const readSync = (name: string) => new TextDecoder().decode(files.get(name));
  const chats = createSavedChats({ ...backend, readSync }, new AbortController().signal);
  const frames = [{ event: "message", seq: 5, data: JSON.stringify({ type: "RUN_STARTED", threadId: thread(1).id, runId: uuid(80) }) }];
  const run = { runId: uuid(80), startSeq: 5, headId: "message-0", frames };
  expect(chats.peekRecord("run", thread(1).id)).toBeUndefined();
  await chats.writeRecord("run", thread(1).id, run);
  expect(chats.peekRecord("run", thread(1).id)).toEqual(run);
  // A new app start reads the newest copy synchronously.
  const restarted = createSavedChats({ ...backend, readSync }, new AbortController().signal);
  expect(restarted.peekRecord("run", thread(1).id)).toEqual(run);
  await restarted.removeRecord("run", thread(1).id);
  expect(restarted.peekRecord("run", thread(1).id)).toBeUndefined();
  expect([...files.keys()].some((name) => name.startsWith("run-"))).toBe(false);

  // A write replaced before it ran is skipped, so an ended run is not written back.
  const writing = chats.writeRecord("run", thread(2).id, { ...run, frames });
  const removing = chats.removeRecord("run", thread(2).id);
  await Promise.all([writing, removing]);
  expect([...files.keys()].some((name) => name.startsWith(`run-${thread(2).id}`))).toBe(false);

  await chats.writeRecord("run", thread(3).id, run);
  await chats.removeChat(thread(3).id);
  expect(createSavedChats({ ...backend, readSync }, new AbortController().signal).peekRecord("run", thread(3).id)).toBeUndefined();

  // A broken copy is ignored.
  files.set(`run-${thread(4).id}.1.json`, new TextEncoder().encode("{"));
  expect(createSavedChats({ ...backend, readSync }, new AbortController().signal).peekRecord("run", thread(4).id)).toBeUndefined();
});

test("keeps the inbox and evicts the least recently used chat at 40 copies", async () => {
  const { files, backend } = storage();
  const cache = createSavedChats(backend, new AbortController().signal);
  const inbox = { bots: [], threads: [thread(1)] };
  await cache.writeInbox(inbox);
  for (let number = 1; number <= 40; number++) await cache.writeChat(thread(number), { messages: [], headId: null });
  await cache.readChat(thread(1).id);
  await cache.writeChat(thread(41), { messages: [], headId: null });
  expect(files.size).toBe(41);
  expect(await cache.readInbox()).toEqual(inbox);
  expect(await cache.readChat(thread(1).id)).toBeDefined();
  expect(await cache.readChat(thread(2).id)).toBeUndefined();
  expect(await cache.readChat(thread(41).id)).toBeDefined();
});

test("caps the total saved UTF-8 bytes at 20 MB, including the inbox", async () => {
  const { files, backend } = storage();
  const cache = createSavedChats(backend, new AbortController().signal);
  await cache.writeInbox({ bots: [], threads: [thread(1)] });
  const large = message(0, "🌱".repeat(1024 * 1024));
  for (let number = 1; number <= 5; number++) {
    await cache.writeChat(thread(number), { messages: [large], headId: large.id });
  }
  expect([...files.values()].reduce((bytes, file) => bytes + file.length, 0)).toBeLessThanOrEqual(20 * 1024 * 1024);
  expect(await cache.readChat(thread(1).id)).toBeUndefined();
  expect(files.size).toBe(5);
});

test("persists empty delta watermarks without replacing the saved inbox", async () => {
  const { backend, files } = storage();
  const signal = new AbortController().signal;
  const cache = createSavedChats(backend, signal);
  const next = "2026-10-01T00:01:00Z";
  const later = "2026-10-01T00:02:00Z";
  const inbox = { bots: [], threads: [thread(1)], syncedAt: at, nextCursor: null };
  await cache.writeInbox(inbox);
  const [file] = files.keys();
  await cache.advanceInboxSync(at, next, signal);
  await cache.advanceInboxSync(next, later, signal);
  expect(files.has(file!)).toBe(true);
  expect(await createSavedChats(backend, signal).readInbox()).toEqual({ ...inbox, syncedAt: later });
});

test("keeps a newer saved reply when an older history request finishes last", async () => {
  const { backend } = storage();
  const signal = new AbortController().signal;
  const cache = createSavedChats(backend, signal);
  await cache.writeChat(thread(1), { messages: [message(0, "Newer reply")], headId: "message-0" }, { signal, observedAt: 2 });
  await cache.writeChat(thread(1), { messages: [message(0, "Older reply")], headId: "message-0" }, { signal, observedAt: 1 });
  expect((await cache.readChat(thread(1).id))?.history.messages[0]?.content).toBe("Newer reply");
});

test("replaces the saved copy with server history and drops a broken or mismatched file", async () => {
  const { files, backend, corrupt } = storage();
  const cache = createSavedChats(backend, new AbortController().signal);
  await cache.writeChat(thread(1), { messages: [message(0)], headId: "message-0" });
  await cache.writeChat(thread(1), { messages: [], headId: null });
  expect(files.size).toBe(1);
  expect((await cache.readChat(thread(1).id))?.history.messages).toHaveLength(0);
  const [name] = files.keys();
  corrupt(name!);
  expect(await cache.readChat(thread(1).id)).toBeUndefined();
  expect(files.size).toBe(0);
  corrupt(`chat-${thread(1).id}.1.json`, JSON.stringify({ thread: thread(2), history: { messages: [], headId: null } }));
  expect(await cache.readChat(thread(1).id)).toBeUndefined();
  expect(files.size).toBe(0);
});

test("remembers unread state in the saved inbox and chat without keeping a read cursor", async () => {
  const { backend } = storage();
  const cache = createSavedChats(backend, new AbortController().signal);
  const row = thread(1);
  await cache.writeInbox({ bots: [], threads: [row] });
  await cache.writeChat(row, { messages: [], headId: null, readPosition: { seq: 1, manualUnreadSeq: 0, unread: true } });
  await cache.updateUnread(row.id, true);
  expect((await cache.readInbox())?.threads[0]).toEqual({ ...row, unread: true });
  expect(await cache.readChat(row.id)).toEqual({ thread: { ...row, unread: true }, history: { messages: [], headId: null } });
  await cache.updateUnread(row.id, false);
  expect((await cache.readInbox())?.threads[0]).toEqual(row);
  expect((await cache.readChat(row.id))?.thread).toEqual(row);
});

test("an old generation gated in a write cannot repopulate a new session's saved scope", async () => {
  const { backend, files } = storage();
  const gate = Promise.withResolvers<void>();
  const writing = Promise.withResolvers<void>();
  const lifetime = new AbortController();
  const enqueue = createSavedQueue();
  const old = createSavedChats({ ...backend, async write(name, bytes, signal) {
    writing.resolve();
    await gate.promise;
    await backend.write(name, bytes, signal);
  } }, lifetime.signal, enqueue);
  const next = createSavedChats(backend, new AbortController().signal, enqueue);
  const pending = old.writeInbox({ bots: [], threads: [thread(1)] });
  await writing.promise;
  lifetime.abort();
  const fresh = next.writeInbox({ bots: [], threads: [thread(2)] });
  gate.resolve();
  await Promise.all([pending, fresh]);
  expect(await old.readInbox()).toBeUndefined();
  expect((await next.readInbox())?.threads.map((row) => row.id)).toEqual([thread(2).id]);
  expect(files.size).toBe(1);
});

test("preserves the current reset and compaction dividers in a saved chat", async () => {
  const { backend } = storage();
  const cache = createSavedChats(backend, new AbortController().signal);
  const row = thread(7);
  const reset = { resetSeq: 8, clearedAt: at };
  const marker = { seq: 12, afterMessageId: "message-0", trigger: "manual" } as const;
  await cache.writeChat(row, { messages: [message(0)], headId: "message-0", reset,
    contextCompaction: { supported: true, awaitingApproval: false, usage: null, warning: null, markers: [marker] } });
  const saved = await cache.readChat(row.id);
  expect(saved?.history.reset).toEqual(reset);
  expect(saved?.history.contextCompaction?.markers).toEqual([marker]);
});

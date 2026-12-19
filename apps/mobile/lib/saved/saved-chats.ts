import { ThreadHistoryResponseSchema, type ThreadHistoryMessage, type ThreadHistoryResponse, type ThreadRecord } from "@ownbot/contracts";
import { contextMarkersByMessage } from "@ownbot/client-core";
import { z } from "zod";
import { inboxSchema, inboxThreadSchema, type Inbox } from "../inbox/inbox";

const MAX_CHATS = 40;
const MAX_MESSAGES = 100;
const MAX_BYTES = 20 * 1024 * 1024;

const savedHistorySchema = ThreadHistoryResponseSchema.pick({ messages: true, headId: true, taskReports: true, reset: true, contextCompaction: true }).extend({
  messages: ThreadHistoryResponseSchema.shape.messages.max(MAX_MESSAGES),
}).superRefine(({ messages, headId }, ctx) => {
  const seen = new Set<string>();
  for (const row of messages) {
    if (seen.has(row.id) || (row.parentId !== null && !seen.has(row.parentId))) {
      ctx.addIssue({ code: "custom", message: "Invalid saved message chain." });
      return;
    }
    seen.add(row.id);
  }
  if (headId !== (messages.at(-1)?.id ?? null)) ctx.addIssue({ code: "custom", message: "Invalid saved chat head." });
});
const savedChatSchema = z.object({ thread: inboxThreadSchema, history: savedHistorySchema });

export function savedHistory(history: ThreadHistoryResponse) {
  const byId = new Map(history.messages.map((row) => [row.id, row]));
  const branch: ThreadHistoryMessage[] = [];
  const seen = new Set<string>();
  let id = history.headId;
  while (id !== null && branch.length < MAX_MESSAGES && !seen.has(id)) {
    const row = byId.get(id);
    if (!row) break;
    seen.add(id);
    id = row.parentId;
    if (history.activeRun && row.runId === history.activeRun.runId && row.role !== "user") continue;
    // Cached messages cannot surface controls that would change the host.
    const { interrupts, teachDraft, surfaces, ...saved } = row;
    branch.push(saved);
  }
  branch.reverse();
  const context = history.contextCompaction;
  const markers = context && Array.from(contextMarkersByMessage(context.markers.slice(-MAX_MESSAGES), branch, history.messages))
    .flatMap(([afterMessageId, list]) => list.map((marker) => ({ ...marker, afterMessageId })))
    .sort((left, right) => left.seq - right.seq);
  return {
    ...(history.reset ? { reset: history.reset } : {}),
    ...(context && markers?.length ? { contextCompaction: { ...context, markers } } : {}),
    messages: branch.map((row, index) => ({ ...row, parentId: branch[index - 1]?.id ?? null })),
    headId: branch.at(-1)?.id ?? null,
    ...(history.taskReports?.length ? { taskReports: history.taskReports.slice(-MAX_MESSAGES) } : {}),
  };
}

interface Entry { name: string; size: number }
export interface SavedFiles {
  list: () => Entry[];
  read: (name: string) => Promise<string>;
  write: (name: string, bytes: Uint8Array, signal: AbortSignal) => Promise<void>;
  rename: (from: string, to: string) => void;
  remove: (name: string) => void;
}

export function createSavedQueue() {
  let tail = Promise.resolve();
  return function enqueue<T>(operation: () => T | Promise<T>): Promise<T | undefined> {
    const next = tail.then(operation).catch(() => undefined);
    tail = next.then(() => undefined);
    return next;
  };
}

export function createSavedChats(files: SavedFiles, signal: AbortSignal, enqueue = createSavedQueue()) {
  let clock = 0;

  function entries() {
    return files.list().flatMap((file) => {
      const match = /^(inbox|chat-[0-9a-f-]{36})\.(\d+)\.json$/i.exec(file.name);
      return match ? [{ ...file, key: match[1]!, used: Number(match[2]) }] : [];
    }).sort((left, right) => right.used - left.used);
  }

  function version(key: string, latest: number) {
    clock = Math.max(Date.now(), latest + 1, clock + 1);
    return `${key}.${clock}.json`;
  }

  function read<T>(key: string, parse: (value: unknown) => T | undefined) {
    return enqueue(async () => {
      if (signal.aborted) return;
      const all = entries();
      const [entry, ...older] = all.filter((file) => file.key === key);
      if (!entry) return;
      let value: T | undefined;
      try {
        if (entry.size <= MAX_BYTES) value = parse(JSON.parse(await files.read(entry.name)));
      } catch { /* Invalid or evicted by the operating system. */ }
      if (signal.aborted) return;
      older.forEach((file) => files.remove(file.name));
      if (!value) files.remove(entry.name);
      else if (key !== "inbox") {
        try { files.rename(entry.name, version(key, all[0]!.used)); } catch { /* The saved copy remains readable. */ }
      }
      return value;
    });
  }

  async function persist(key: string, content: unknown, active = signal) {
    if (active.aborted) return;
    const bytes = new TextEncoder().encode(JSON.stringify(content));
    const prior = entries();
    if (bytes.length <= MAX_BYTES) await files.write(version(key, prior[0]?.used ?? 0), bytes, active);
    if (active.aborted) return;
    const seen = new Set<string>();
    let bytesUsed = 0;
    let chats = 0;
    // Keep space for the inbox first, then keep the most recently used chats.
    const newest = entries().sort((left, right) => Number(right.key === "inbox") - Number(left.key === "inbox"));
    for (const entry of newest) {
      const chat = entry.key !== "inbox";
      if (seen.has(entry.key) || (entry.key === key && bytes.length > MAX_BYTES) ||
        bytesUsed + entry.size > MAX_BYTES || (chat && chats >= MAX_CHATS)) {
        files.remove(entry.name);
      } else {
        seen.add(entry.key);
        bytesUsed += entry.size;
        if (chat) chats++;
      }
    }
  }

  const write = (key: string, content: unknown) => enqueue(() => persist(key, content));

  function updateUnread(id: string, unread: boolean, foreground?: AbortSignal) {
    const key = `chat-${inboxThreadSchema.shape.id.parse(id)}`;
    const active = foreground ? AbortSignal.any([foreground, signal]) : signal;
    return enqueue(async () => {
      if (active.aborted) return;
      const inboxFile = entries().find((file) => file.key === "inbox");
      const chatFile = entries().find((file) => file.key === key);
      if (inboxFile && inboxFile.size <= MAX_BYTES) {
        const inbox = inboxSchema.safeParse(JSON.parse(await files.read(inboxFile.name)));
        const row = inbox.success && inbox.data.threads.find((thread) => thread.id === id);
        if (inbox.success && row && row.unread !== unread) {
          row.unread = unread;
          const bot = inbox.data.bots.find((bot) => bot.id === row.botId);
          if (bot) bot.unreadChats = Math.max(0, bot.unreadChats + (unread ? 1 : -1));
          await persist("inbox", inbox.data, active);
        }
      }
      if (!active.aborted && chatFile && chatFile.size <= MAX_BYTES) {
        const chat = savedChatSchema.safeParse(JSON.parse(await files.read(chatFile.name)));
        if (chat.success && chat.data.thread.id === id && chat.data.thread.unread !== unread) {
          await persist(key, { ...chat.data, thread: { ...chat.data.thread, unread } }, active);
        }
      }
    });
  }

  return {
    readInbox: () => read("inbox", (value) => {
      const parsed = inboxSchema.safeParse(value);
      return parsed.success ? parsed.data : undefined;
    }),
    writeInbox: (inbox: Inbox) => write("inbox", inbox),
    readChat: (id: string) => read(`chat-${inboxThreadSchema.shape.id.parse(id)}`, (value) => {
      const parsed = savedChatSchema.safeParse(value);
      return parsed.success && parsed.data.thread.id === id ? parsed.data : undefined;
    }),
    writeChat: (thread: ThreadRecord, history: ThreadHistoryResponse) =>
      write(`chat-${inboxThreadSchema.shape.id.parse(thread.id)}`, { thread, history: savedHistory(history) }),
    updateUnread,
    removeChat: (id: string) => enqueue(() => {
      if (!signal.aborted) entries().filter((entry) => entry.key === `chat-${id}`).forEach((entry) => files.remove(entry.name));
    }),
  };
}

export type SavedChats = ReturnType<typeof createSavedChats>;

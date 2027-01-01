import { ThreadHistoryResponseSchema, type ThreadHistoryMessage, type ThreadHistoryResponse, type ThreadRecord } from "@ownbot/contracts";
import { contextMarkersByMessage } from "@ownbot/client-core";
import { z } from "zod";
import { liveRunSchema } from "../chat/live-run";
import { pendingSendSchema } from "../chat/pending-send";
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
const savedChatSchema = z.object({ thread: inboxThreadSchema, history: savedHistorySchema, observedAt: z.number().optional() });
/** Small per-chat records that must outlive the process: a running reply and a send cut off mid-request. */
const recordSchemas = { run: liveRunSchema, send: pendingSendSchema };
type RecordKind = keyof typeof recordSchemas;
type RecordOf<Kind extends RecordKind> = z.infer<(typeof recordSchemas)[Kind]>;
const inboxSyncSchema = z.object({
  since: inboxSchema.shape.syncedAt.unwrap(), syncedAt: inboxSchema.shape.syncedAt.unwrap(),
});

interface ChatWrite {
  signal: AbortSignal;
  observedAt: number;
  canWrite?: (() => Promise<boolean>) | undefined;
}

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
  /** A synchronous read, for drawing an opened chat on its first frame. */
  readSync?: (name: string) => string;
  write: (name: string, bytes: Uint8Array, signal: AbortSignal, canCommit?: () => Promise<boolean>) => Promise<boolean | void>;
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

type SavedChat = z.infer<typeof savedChatSchema>;

export function createSavedChats(files: SavedFiles, signal: AbortSignal, enqueue = createSavedQueue()) {
  let clock = 0;
  // The copies this session read or wrote, so a chat opened again draws at once.
  const recent = new Map<string, SavedChat>();
  // Chat records by file key, read from disk at most once per session; null when there is none.
  const records = new Map<string, unknown>();
  const recordKey = (kind: RecordKind, id: string) => `${kind}-${inboxThreadSchema.shape.id.parse(id)}`;

  function remember(id: string, chat: SavedChat) {
    recent.delete(id);
    recent.set(id, chat);
    for (const oldest of recent.keys()) {
      if (recent.size <= MAX_CHATS) break;
      recent.delete(oldest);
    }
  }

  function parseChat(id: string, value: unknown) {
    const parsed = savedChatSchema.safeParse(value);
    return parsed.success && parsed.data.thread.id === id ? parsed.data : undefined;
  }

  function peekChat(id: string): SavedChat | undefined {
    if (signal.aborted) return;
    const known = recent.get(id);
    if (known || !files.readSync) return known;
    const key = `chat-${inboxThreadSchema.shape.id.parse(id)}`;
    const [entry] = entries().filter((file) => file.key === key);
    if (!entry || entry.size > MAX_BYTES) return;
    try {
      const value = parseChat(id, JSON.parse(files.readSync(entry.name)));
      if (value) remember(id, value);
      return value;
    } catch { return; /* Moved by a write, or evicted; the queued read finds the current copy. */ }
  }

  function entries() {
    return files.list().flatMap((file) => {
      const match = /^(inbox|inbox-sync|(?:chat|run|send)-[0-9a-f-]{36})\.(\d+)\.json$/i.exec(file.name);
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
      else if (key.startsWith("chat-")) {
        try { files.rename(entry.name, version(key, all[0]!.used)); } catch { /* The saved copy remains readable. */ }
      }
      return value;
    });
  }

  async function persist(key: string, content: unknown, active = signal, canCommit?: () => Promise<boolean>) {
    if (active.aborted) return;
    const bytes = new TextEncoder().encode(JSON.stringify(content));
    const prior = entries();
    if (bytes.length <= MAX_BYTES &&
      await files.write(version(key, prior[0]?.used ?? 0), bytes, active, canCommit) === false) return;
    if (active.aborted) return;
    const seen = new Set<string>();
    let bytesUsed = 0;
    let chats = 0;
    // Keep space for the inbox first, then keep the most recently used chats.
    const priority = (key: string) => key === "inbox" ? 2 : key === "inbox-sync" ? 1 : 0;
    const newest = entries().sort((left, right) => priority(right.key) - priority(left.key));
    for (const entry of newest) {
      const chat = entry.key.startsWith("chat-");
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

  function peekRecord<Kind extends RecordKind>(kind: Kind, id: string): RecordOf<Kind> | undefined {
    if (signal.aborted) return;
    const key = recordKey(kind, id);
    const known = records.get(key);
    if (known !== undefined) return (known ?? undefined) as RecordOf<Kind> | undefined;
    let value: RecordOf<Kind> | undefined;
    const [entry] = entries().filter((file) => file.key === key);
    if (entry && files.readSync && entry.size <= MAX_BYTES) {
      try {
        const parsed = recordSchemas[kind].safeParse(JSON.parse(files.readSync(entry.name)));
        if (parsed.success) value = parsed.data as RecordOf<Kind>;
      } catch { /* Moved by a write, or evicted. */ }
    }
    records.set(key, value ?? null);
    return value;
  }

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
          const next = { ...chat.data, thread: { ...chat.data.thread, unread } };
          await persist(key, next, active);
          if (!active.aborted) remember(id, next);
        }
      }
    });
  }

  const readInboxSync = () => read("inbox-sync", (value) => {
    const parsed = inboxSyncSchema.safeParse(value);
    return parsed.success ? parsed.data : undefined;
  });

  return {
    readInbox: async () => {
      const [inbox, sync] = await Promise.all([read("inbox", (value) => {
        const parsed = inboxSchema.safeParse(value);
        return parsed.success ? parsed.data : undefined;
      }), readInboxSync()]);
      if (!inbox?.syncedAt || !sync) return inbox;
      const baseline = Date.parse(inbox.syncedAt);
      return Date.parse(sync.since) <= baseline && baseline <= Date.parse(sync.syncedAt)
        ? { ...inbox, syncedAt: sync.syncedAt } : inbox;
    },
    writeInbox: (inbox: Inbox, active = signal) => enqueue(() => persist("inbox", inbox, AbortSignal.any([active, signal]))),
    async advanceInboxSync(since: string, syncedAt: string, active: AbortSignal) {
      const previous = await readInboxSync();
      // An empty delta also covers the interval from the last full inbox snapshot.
      const baseline = previous?.syncedAt === since ? previous.since : since;
      await enqueue(() => persist("inbox-sync", { since: baseline, syncedAt }, AbortSignal.any([active, signal])));
    },
    chatIds: () => enqueue(() => signal.aborted ? [] : [...new Set(entries()
      .filter(({ key }) => key.startsWith("chat-")).map(({ key }) => key.slice(5)))]),
    readChat: async (id: string) => {
      const value = await read(`chat-${inboxThreadSchema.shape.id.parse(id)}`, (raw) => parseChat(id, raw));
      if (value) remember(id, value);
      else recent.delete(id);
      return value;
    },
    peekChat,
    writeChat: (thread: ThreadRecord, history: ThreadHistoryResponse, options?: ChatWrite) => {
      const key = `chat-${inboxThreadSchema.shape.id.parse(thread.id)}`;
      return enqueue(async () => {
        const active = options ? AbortSignal.any([signal, options.signal]) : signal;
        if (active.aborted) return;
        const [prior] = entries().filter((entry) => entry.key === key);
        if (options && prior && prior.size <= MAX_BYTES) {
          try {
            const previous = savedChatSchema.safeParse(JSON.parse(await files.read(prior.name)));
            if (previous.success && (previous.data.observedAt ?? 0) > options.observedAt) return;
          } catch { /* A broken copy can be replaced. */ }
        }
        if (active.aborted || (options?.canWrite && !await options.canWrite())) return;
        const chat: SavedChat = { thread, history: savedHistory(history), observedAt: options?.observedAt };
        await persist(key, chat, active, options?.canWrite);
        if (!active.aborted) remember(thread.id, chat);
      });
    },
    updateUnread,
    removeChat: (id: string, active = signal) => enqueue(() => {
      if (signal.aborted || active.aborted) return;
      recent.delete(id);
      const keys = [`chat-${id}`, ...(Object.keys(recordSchemas) as RecordKind[]).map((kind) => recordKey(kind, id))];
      keys.slice(1).forEach((key) => records.set(key, null));
      entries().filter((entry) => keys.includes(entry.key)).forEach((entry) => files.remove(entry.name));
    }),
    peekRecord,
    /** Keeps only the newest copy: a write that a later write or removal replaced is skipped. */
    writeRecord: <Kind extends RecordKind>(kind: Kind, id: string, value: RecordOf<Kind>) => {
      const key = recordKey(kind, id);
      records.set(key, value);
      return enqueue(async () => {
        if (records.get(key) === value) await persist(key, value);
      });
    },
    removeRecord: (kind: RecordKind, id: string) => {
      const key = recordKey(kind, id);
      records.set(key, null);
      return enqueue(() => {
        if (signal.aborted || records.get(key) !== null) return;
        entries().filter((entry) => entry.key === key).forEach((entry) => files.remove(entry.name));
      });
    },
  };
}

export type SavedChats = ReturnType<typeof createSavedChats>;

import { type ChannelToolHistoryInputSchema, plainMentionText, TOOL_RESULT_MAX_BYTES } from "@ownbot/contracts";
import { type ChannelActor, type ChannelMessageRow, type ChannelTaskRow, type Db, channelTasksOfMessages, listChannelMessages } from "@ownbot/db";
import type { z } from "zod";

const PAGE_CHARACTERS = 24_000;
const MESSAGE_CHARACTERS = 16_000;
const TASK_CHARACTERS = 2_000;
const RESULT_BYTES = TOOL_RESULT_MAX_BYTES - 512;
const MESSAGE_TEXT_BYTES = MESSAGE_CHARACTERS * 3 + 2;
const jsonBytes = (value: unknown) => Buffer.byteLength(JSON.stringify(value));

function textPrefix(text: string, characters: number, bytes: number): string {
  let end = Math.min(text.length, characters);
  if (jsonBytes(text.slice(0, end)) > bytes) {
    let start = 0;
    while (start < end) {
      const middle = Math.ceil((start + end) / 2);
      if (jsonBytes(text.slice(0, middle)) <= bytes) start = middle;
      else end = middle - 1;
    }
    end = start;
  }
  // Keep each surrogate pair in one result when reading successive parts.
  if (/[\uD800-\uDBFF]/u.test(text[end - 1] ?? "") && /[\uDC00-\uDFFF]/u.test(text[end] ?? "")) end--;
  return text.slice(0, end);
}

function messageEntry(row: ChannelMessageRow, text: string) {
  return {
    id: row.id, seq: row.seq, author: textPrefix(row.authorName ?? "Person", 1_000, 3_002), authorKind: row.authorKind, text,
    ...(row.attachments?.length ? { attachments: row.attachments } : {}),
    ...(row.replyToMessageId ? { replyToMessageId: row.replyToMessageId } : {}),
  };
}

/** Offsets count UTF-16 code units in the same display text used by the page. */
export function channelHistoryMessagePart(row: ChannelMessageRow, offset: number) {
  const text = plainMentionText(row.text);
  const start = Math.min(offset, text.length);
  const part = textPrefix(text.slice(start), MESSAGE_CHARACTERS, MESSAGE_TEXT_BYTES);
  const end = start + part.length;
  return {
    message: messageEntry(row, part), offset: start,
    totalCharacters: text.length, nextOffset: end < text.length ? end : null,
  };
}

function cutMessage(text: string) {
  if (text.length <= MESSAGE_CHARACTERS && jsonBytes(text) <= MESSAGE_TEXT_BYTES) return { text, omittedOffset: null };
  const marker = "\n[Middle omitted]\n";
  const head = textPrefix(text, 12_000, 36_000);
  const tailLimit = Math.min(text.length - head.length, MESSAGE_CHARACTERS - head.length - marker.length);
  // Escaped control characters can take six bytes each in JSON.
  const tailBytes = MESSAGE_TEXT_BYTES - jsonBytes(head + marker);
  let tail = text.slice(-Math.min(tailLimit, Math.floor(tailBytes / 6)));
  if (/[\uDC00-\uDFFF]/u.test(tail[0] ?? "")) tail = tail.slice(1);
  return { text: head + marker + tail, omittedOffset: head.length };
}

export function boundChannelHistoryPage(
  rows: readonly ChannelMessageRow[], olderCursor: number | null,
  tasksByMessage: ReadonlyMap<string, readonly Pick<ChannelTaskRow, "id" | "recipientBotId" | "status">[]>,
) {
  const messages: ReturnType<typeof messageEntry>[] = [];
  const cutMessages: { messageId: string; totalCharacters: number; offset: number }[] = [];
  let budget = PAGE_CHARACTERS;
  let bytes = RESULT_BYTES;
  for (const row of [...rows].reverse()) {
    const text = plainMentionText(row.text);
    const shown = cutMessage(text);
    const entry = messageEntry(row, shown.text);
    const cut = shown.omittedOffset === null ? undefined : { messageId: row.id, totalCharacters: text.length, offset: shown.omittedOffset };
    const size = jsonBytes(entry) + (cut ? jsonBytes(cut) : 0) + 2;
    if (shown.text.length > budget || size > bytes) break;
    budget -= shown.text.length;
    bytes -= size;
    messages.push(entry);
    if (cut) cutMessages.push(cut);
  }
  const tasks = messages.flatMap((message) => (tasksByMessage.get(message.id) ?? []).flatMap((task) => {
    const entry = { taskId: task.id, messageId: message.id, recipientBotId: task.recipientBotId, status: task.status, text: "" };
    const available = bytes - jsonBytes(entry) - 1;
    if (available < 0) return [];
    entry.text = textPrefix(message.text, Math.min(TASK_CHARACTERS, budget), available + 2);
    budget -= entry.text.length;
    bytes -= jsonBytes(entry) + 1;
    return [entry];
  }));
  messages.reverse();
  return { messages, tasks, cutMessages, olderBefore: messages.length < rows.length ? messages[0]!.seq : olderCursor };
}

export async function readChannelToolHistory(
  db: Db, actor: ChannelActor, channelId: string, args: z.infer<typeof ChannelToolHistoryInputSchema>,
) {
  const before = args.beforeSequence ?? args.before;
  const scope = { actor, channelId, visibleOnly: true };
  const page = await listChannelMessages(db, args.messageId
    ? { ...scope, messageId: args.messageId.toLowerCase(), limit: 1 }
    : { ...scope, limit: args.limit ?? 100, ...(before === undefined ? {} : { before }) });
  if (!page) return undefined;
  if (args.messageId) {
    const [message] = page.messages;
    return message && channelHistoryMessagePart(message, args.offset ?? 0);
  }
  const tasks = await channelTasksOfMessages(db, actor.userId, page.messages.map((row) => row.id));
  return boundChannelHistoryPage(page.messages, page.olderCursor, tasks);
}

import { z } from "zod";

/** Longest thread title, in UTF-16 code units after trimming: the rename API and the rename_thread tool. */
export const THREAD_TITLE_MAX_LENGTH = 200;

/**
 * Who set a thread's title. "first_message": the server, from the first user message; only such a
 * title may be replaced by a generated one. "ai": generated after the first run. "user": the user
 * named the thread (rename, create with a title, or the rename_thread tool they approved); it is
 * never replaced. A thread without a title has no source.
 */
export const THREAD_TITLE_SOURCES = ["first_message", "ai", "user"] as const;
export type ThreadTitleSource = (typeof THREAD_TITLE_SOURCES)[number];

/** Longest automatic title (from the first message, or generated), in code points. */
export const THREAD_AUTO_TITLE_MAX_LENGTH = 60;

/**
 * An automatic title from free text: whitespace collapsed, trimmed, and when too long cut at a
 * code-point boundary to end in "…" within THREAD_AUTO_TITLE_MAX_LENGTH. Undefined when no text is left.
 */
export function shortThreadTitle(text: string): string | undefined {
  const collapsed = text.replace(/\s+/g, " ").trim();
  if (!collapsed) return undefined;
  const points = Array.from(collapsed);
  if (points.length <= THREAD_AUTO_TITLE_MAX_LENGTH) return collapsed;
  return `${points.slice(0, THREAD_AUTO_TITLE_MAX_LENGTH - 1).join("").trimEnd()}…`;
}

export const ThreadIdSchema = z.string().uuid();
export const MessageIdSchema = z.string().min(1).refine((id) => !id.includes("\u0000"));
const TitleSchema = z.string().trim().min(1).max(THREAD_TITLE_MAX_LENGTH);
export const CreateThreadBodySchema = z.object({ title: TitleSchema.optional() }).strict();
export const RenameThreadBodySchema = z.object({ title: TitleSchema }).strict();
export const ClearThreadContextResponseSchema = z.object({
  resetSeq: z.number().int().positive().safe(),
  clearedAt: z.string().datetime(),
});
export type ThreadContextReset = z.infer<typeof ClearThreadContextResponseSchema>;
export const ThreadRecordSchema = z.object({
  id: z.string(), botId: z.string(), title: z.string().nullable(),
  createdAt: z.string(), updatedAt: z.string(), archivedAt: z.string().nullable(),
  unread: z.boolean().default(false),
});
const ThreadEventPositionSchema = z.number().int().nonnegative().safe();
export const THREAD_REPLY_EVENT = "ownbot.thread_reply";
export const THREAD_MARKED_UNREAD_EVENT = "ownbot.thread_marked_unread";
export const ThreadReadPositionSchema = z.object({
  seq: ThreadEventPositionSchema,
  manualUnreadSeq: ThreadEventPositionSchema,
  unread: z.boolean(),
});
export const ReadThroughBodySchema = z.object({ action: z.literal("read"), seq: ThreadEventPositionSchema }).strict();
export const ThreadReadStateBodySchema = z.discriminatedUnion("action", [
  ReadThroughBodySchema,
  z.object({ action: z.literal("unread") }).strict(),
]);
export type ThreadReadPosition = z.infer<typeof ThreadReadPositionSchema>;
export type ThreadReadStateBody = z.infer<typeof ThreadReadStateBodySchema>;
export const ThreadResponseSchema = z.object({ thread: ThreadRecordSchema });
export const ThreadsResponseSchema = z.object({ threads: z.array(ThreadRecordSchema) });
/** GET /api/threads: one page of the actor's chats across all their bots; nothing else is accepted. */
const ThreadSyncTimeSchema = z.string().datetime({ offset: true })
  .refine((value) => !value.startsWith("0000-") && Number.isFinite(Date.parse(value)), "Invalid sync date.");
export const ThreadListQuerySchema = z.object({
  cursor: ThreadIdSchema.optional(),
  limit: z.coerce.number().int().min(1).max(100).default(30),
  changedSince: ThreadSyncTimeSchema.optional(),
}).strict();
export const ThreadPageSchema = z.object({
  threads: z.array(ThreadRecordSchema),
  nextCursor: ThreadIdSchema.nullable(),
  // Mobile also connects to hosts that predate incremental sync.
  syncedAt: ThreadSyncTimeSchema.optional(),
  // Incremental pages only: chats the actor can no longer see (archived bot, lost access). Drop them by id.
  removed: z.array(ThreadIdSchema).optional(),
});
export const EXPORT_FORMATS = ["json", "md"] as const;
export const ExportFormatSchema = z.enum(EXPORT_FORMATS);
export const ExportQuerySchema = z.array(ExportFormatSchema).length(1).transform((formats) => formats[0]!);
export const ThreadExportSchema = z.object({
  format: z.literal("ownbot.thread-export"), version: z.literal(1), exportedAt: z.string(),
  bot: z.object({ id: z.string(), name: z.string() }),
  thread: z.object({ id: z.string(), title: z.string().nullable(), createdAt: z.string(), archivedAt: z.string().nullable() }),
  messages: z.array(z.object({ id: z.string(), role: z.string(), text: z.string(), createdAt: z.string() })),
});
export type ExportFormat = z.infer<typeof ExportFormatSchema>;
export type ThreadRecord = z.infer<typeof ThreadRecordSchema>;
export type ThreadListQuery = z.infer<typeof ThreadListQuerySchema>;
export type ThreadPage = z.infer<typeof ThreadPageSchema>;
export type CreateThreadBody = z.infer<typeof CreateThreadBodySchema>;

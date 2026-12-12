import { z } from "zod";
import { redactCliOutput } from "./step-label.ts";
import { untrustedJson, utf8Bytes } from "./untrusted-json.ts";

/**
 * A bot's own memory: short facts the bot keeps across its
 * chats. "essential" ones go with every turn (within ESSENTIAL_MEMORY_BUDGET_BYTES); "searchable"
 * ones the bot finds with search_memories. A memory with a site is about one website.
 */
export const BOT_MEMORY_MAX_CHARACTERS = 500;
export const BOT_MEMORY_LIMIT_DEFAULT = 64;
export const BOT_MEMORY_LIMIT_MIN = 16;
export const BOT_MEMORY_LIMIT_MAX = 200;
export const ESSENTIAL_MEMORY_BUDGET_BYTES = 8_960;
export const BOT_MEMORY_SITE_MAX_LENGTH = 253;

export const MEMORY_REVIEW_INTERVALS = [0, 10, 20, 40] as const;
export type MemoryReviewInterval = (typeof MEMORY_REVIEW_INTERVALS)[number];
export const DEFAULT_MEMORY_REVIEW_INTERVAL: MemoryReviewInterval = 20;
export const MemoryReviewIntervalSchema = z.custom<MemoryReviewInterval>(
  (value) => MEMORY_REVIEW_INTERVALS.some((interval) => interval === value),
  "Choose one of the supported memory review intervals.",
);

export function essentialMemoryBytes(texts: readonly string[]): number {
  return utf8Bytes(untrustedJson(texts.map(redactCliOutput)));
}

export const BOT_MEMORY_ORIGINS = ["manual", "automatic", "review"] as const;
export type BotMemoryOrigin = (typeof BOT_MEMORY_ORIGINS)[number];
export const BOT_MEMORY_INCLUSIONS = ["essential", "searchable"] as const;
export type BotMemoryInclusion = (typeof BOT_MEMORY_INCLUSIONS)[number];

/**
 * Site associations use a normalized DNS name from an HTTP URL or a bare host.
 */
export function normalizeMemorySite(raw: string): string | undefined {
  const value = raw.trim();
  const httpPrefix = /^https?:\/\//i.exec(value)?.[0];
  if (!httpPrefix && /^[a-z][a-z\d+.-]*:\/\//i.test(value)) return undefined;
  const authority = value.slice(httpPrefix?.length ?? 0).split(/[/?#]/u, 1)[0];
  if (!authority || /[\s\\]/u.test(authority) || (!httpPrefix && authority.includes("@"))) return undefined;

  let host: string;
  try {
    host = new URL(httpPrefix ? value : `https://${value}`).hostname.toLowerCase();
  } catch {
    return undefined;
  }
  if (host.endsWith(".")) host = host.slice(0, -1);
  if (host.startsWith("www.")) host = host.slice(4);
  if (host.length > BOT_MEMORY_SITE_MAX_LENGTH) return undefined;

  const labels = host.split(".");
  const validLabel = /^[a-z\d](?:[a-z\d-]{0,61}[a-z\d])?$/u;
  if (labels.length < 2 || !labels.every((label) => validLabel.test(label)) || /^\d+$/u.test(labels.at(-1)!)) return undefined;
  return host;
}

const memoryText = z.string()
  .max(BOT_MEMORY_MAX_CHARACTERS, `Keep the fact within ${BOT_MEMORY_MAX_CHARACTERS} UTF-16 code units.`)
  .refine((text) => text.trim() !== "" && !text.includes("\0"), "Supply a nonblank fact without NUL characters.");
const memorySite = z.string().max(2048).transform((raw, ctx) => {
  const site = normalizeMemorySite(raw);
  if (site !== undefined) return site;
  ctx.addIssue({ code: z.ZodIssueCode.custom, message: "Supply a dotted DNS hostname or an HTTP(S) address." });
  return z.NEVER;
});

export const BotMemorySchema = z.object({
  id: z.string().uuid(),
  text: z.string(),
  origin: z.enum(BOT_MEMORY_ORIGINS),
  inclusion: z.enum(BOT_MEMORY_INCLUSIONS),
  /** The person wrote it or chose its inclusion: the bot cannot change or forget it. */
  userControlled: z.boolean(),
  site: z.string().nullable(),
  createdAt: z.string(),
  updatedAt: z.string(),
}).strict();
export type BotMemory = z.infer<typeof BotMemorySchema>;

export const BotMemoryListSchema = z.object({
  memories: z.array(BotMemorySchema),
  limit: z.number().int(),
  essentialBytes: z.number().int(),
  essentialBudgetBytes: z.number().int(),
}).strict();
export type BotMemoryList = z.infer<typeof BotMemoryListSchema>;

export const CreateBotMemoryBodySchema = z.object({
  text: memoryText,
  inclusion: z.enum(BOT_MEMORY_INCLUSIONS).optional(),
  site: memorySite.nullable().optional(),
}).strict();
export type CreateBotMemoryBody = z.infer<typeof CreateBotMemoryBodySchema>;

export const UpdateBotMemoryBodySchema = CreateBotMemoryBodySchema.partial().strict()
  .refine(({ text, inclusion, site }) => text !== undefined || inclusion !== undefined || site !== undefined,
    { message: "Specify at least one memory field to change." });
export type UpdateBotMemoryBody = z.infer<typeof UpdateBotMemoryBodySchema>;

export const BotMemoryResponseSchema = z.object({ memory: BotMemorySchema }).strict();

/** Stable names used to route bot memory tool calls. */
export const REMEMBER_TOOL = "remember";
export const FORGET_MEMORY_TOOL = "forget_memory";
export const SEARCH_MEMORIES_TOOL = "search_memories";
export const RECALL_MEMORY_TOOL = "recall_memory";
export const BOT_MEMORY_TOOLS: readonly string[] = [REMEMBER_TOOL, FORGET_MEMORY_TOOL, SEARCH_MEMORIES_TOOL, RECALL_MEMORY_TOOL];

/** pgvector's HNSW dimension limit for single-precision vectors. */
export const MEMORY_EMBEDDING_MAX_DIMENSION = 2_000;

/**
 * What one finished turn changed in the bot's memory, net: a memory added and then forgotten in the
 * same turn is not listed. Logged on the thread as the CUSTOM event BOT_MEMORY_CHANGED_EVENT.
 */
export const BOT_MEMORY_CHANGED_EVENT = "memory.changed";
export const BotMemoryChangeSchema = z.object({
  action: z.enum(["added", "updated", "forgotten"]),
  memoryId: z.string().uuid(),
  text: z.string(),
}).strict();
export type BotMemoryChange = z.infer<typeof BotMemoryChangeSchema>;
export const BotMemoryChangedSchema = z.object({
  runId: z.string().uuid(), changes: z.array(BotMemoryChangeSchema).min(1), origin: z.literal("review").optional(),
}).strict();
export type BotMemoryChanged = z.infer<typeof BotMemoryChangedSchema>;

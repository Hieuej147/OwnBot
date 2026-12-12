import { and, asc, desc, eq, getTableColumns, inArray, sql } from "drizzle-orm";
import {
  BOT_MEMORY_CHANGED_EVENT,
  type BotMemoryChange,
  type BotMemoryInclusion,
  ESSENTIAL_MEMORY_BUDGET_BYTES,
  type MemoryContext,
  MemoryContextSchema,
  essentialMemoryBytes,
  memoryContext,
  redactCliOutput,
} from "@ownbot/contracts";
import { type AppliedMemoryChanges, type MemoryChangeStatus, type MemoryState, type StagedMemoryChange, applyMemoryChanges } from "@ownbot/contracts";
import type { Db, DbTransaction } from "../client.ts";
import { botMemories, botMemoryChanges, botMemorySearchVector, bots, runs, threads } from "../schema.ts";
import { TERMINAL_RUN_STATUSES } from "./run-result.ts";
import { insertEvents } from "./events.ts";
import { stageBotMemorySync } from "./bot-memory-embeddings.ts";

export type BotMemoryRow = typeof botMemories.$inferSelect;
type BotScope = { userId: string; botId: string };
type MemorySync = { semanticMemoryEnabled?: boolean };

/** At most this many memories come back from one search_memories call. */
export const BOT_MEMORY_SEARCH_LIMIT = 10;
/** At most this many memories are attached to a page of one website. */
export const SITE_MEMORY_LIMIT = 5;

const ownedBy = (scope: BotScope) => and(eq(botMemories.userId, scope.userId), eq(botMemories.botId, scope.botId));

/** The bot's memories: essential first, then the newest first. */
export function listBotMemories(db: Db | DbTransaction, scope: BotScope): Promise<BotMemoryRow[]> {
  return db.select().from(botMemories).where(ownedBy(scope))
    .orderBy(sql`${botMemories.inclusion} = 'essential' desc`, desc(botMemories.createdAt), desc(botMemories.id));
}

/** The essential memories' size against ESSENTIAL_MEMORY_BUDGET_BYTES. */
export function essentialBytesOf(rows: readonly Pick<BotMemoryRow, "inclusion" | "text">[]): number {
  return essentialMemoryBytes(rows.filter((row) => row.inclusion === "essential").map((row) => row.text));
}

/** The bot row locked for this transaction, so counts and the budget hold until it commits. */
async function lockBot(tx: DbTransaction, scope: BotScope) {
  const [bot] = await tx.select({
    id: bots.id, memoryLimit: bots.memoryLimit, memoryClearVersion: bots.memoryClearVersion,
    memoryReviewInterval: bots.memoryReviewInterval, archivedAt: bots.archivedAt,
  }).from(bots)
    .where(and(eq(bots.id, scope.botId), eq(bots.userId, scope.userId))).for("update");
  return bot;
}

const sameText = (a: string, b: string) => a.toLowerCase() === b.toLowerCase();

/** Whether the essential memories still fit the budget with `text` among them (in place of `replacing`). */
function fitsEssential(rows: readonly BotMemoryRow[], text: string, replacing?: string): boolean {
  const essential = rows.filter((row) => row.inclusion === "essential" && row.id !== replacing).map((row) => row.text);
  return essentialMemoryBytes([...essential, text]) <= ESSENTIAL_MEMORY_BUDGET_BYTES;
}

export type BotMemoryWriteResult =
  | { status: "saved"; memory: BotMemoryRow }
  | { status: "not_found" | "limit" | "duplicate" | "essential_budget" };

interface PersonMemoryFields { text?: string; inclusion?: BotMemoryInclusion; site?: string | null }

/**
 * The person adds a memory (the bot's Memory panel): it is theirs (user_controlled), so the bot
 * cannot change or forget it. Without an inclusion it is essential while the budget allows,
 * else searchable; an explicit essential beyond the budget is refused. The bot keeps at most its
 * memory_limit memories, and one text once (ignoring case).
 */
export async function createBotMemory(db: Db, input: BotScope & MemorySync & PersonMemoryFields & { text: string }): Promise<BotMemoryWriteResult> {
  return db.transaction(async (tx) => {
    const bot = await lockBot(tx, input);
    if (!bot) return { status: "not_found" };
    const text = input.text.trim();
    const rows = await listBotMemories(tx, input);
    if (rows.some((row) => sameText(row.text, text))) return { status: "duplicate" };
    if (rows.length >= bot.memoryLimit) return { status: "limit" };
    const fits = fitsEssential(rows, text);
    if (input.inclusion === "essential" && !fits) return { status: "essential_budget" };
    const [memory] = await tx.insert(botMemories).values({
      userId: input.userId, botId: input.botId, text, origin: "manual",
      inclusion: input.inclusion ?? (fits ? "essential" : "searchable"),
      userControlled: true, site: input.site ?? null,
    }).returning();
    if (input.semanticMemoryEnabled) await stageBotMemorySync(tx, { ...input, memoryId: memory!.id });
    return { status: "saved", memory: memory! };
  });
}

/** The person edits a memory; any edit makes it theirs (user_controlled). */
export async function updateBotMemory(db: Db, input: BotScope & MemorySync & PersonMemoryFields & { memoryId: string }): Promise<BotMemoryWriteResult> {
  return db.transaction(async (tx) => {
    const bot = await lockBot(tx, input);
    if (!bot) return { status: "not_found" };
    const rows = await listBotMemories(tx, input);
    const current = rows.find((row) => row.id === input.memoryId);
    if (!current) return { status: "not_found" };
    const text = input.text?.trim() ?? current.text;
    if (rows.some((row) => row.id !== current.id && sameText(row.text, text))) return { status: "duplicate" };
    const inclusion = input.inclusion ?? current.inclusion;
    if (inclusion === "essential" && (current.inclusion !== "essential" || text !== current.text)
      && !fitsEssential(rows, text, current.id)) return { status: "essential_budget" };
    const [memory] = await tx.update(botMemories).set({
      text, inclusion, userControlled: true,
      site: input.site === undefined ? current.site : input.site,
      updatedAt: sql`clock_timestamp()`,
    }).where(and(ownedBy(input), eq(botMemories.id, current.id))).returning();
    if (input.semanticMemoryEnabled) await stageBotMemorySync(tx, input);
    return { status: "saved", memory: memory! };
  });
}

/** The person deletes a memory. False when it is not theirs or is gone. */
export async function deleteBotMemory(db: Db, input: BotScope & MemorySync & { memoryId: string }): Promise<boolean> {
  return db.transaction(async (tx) => {
    if (!await lockBot(tx, input)) return false;
    const [deleted] = await tx.delete(botMemories).where(and(ownedBy(input), eq(botMemories.id, input.memoryId)))
      .returning({ id: botMemories.id });
    if (!deleted) return false;
    await markMemoryClearedIfEmpty(tx, input);
    if (input.semanticMemoryEnabled) await stageBotMemorySync(tx, input);
    return true;
  });
}

/** Clears the bot's committed memories and cascades their derived vectors. */
export async function clearBotMemories(db: Db, input: BotScope & MemorySync): Promise<void> {
  await db.transaction(async (tx) => {
    if (!await lockBot(tx, input)) return;
    await tx.delete(botMemories).where(ownedBy(input));
    // An in-flight review must drop its draft so it cannot restore cleared memories.
    await markMemoryClearedIfEmpty(tx, input);
    if (input.semanticMemoryEnabled) await stageBotMemorySync(tx, input);
  });
}

async function markMemoryClearedIfEmpty(tx: DbTransaction, scope: BotScope): Promise<void> {
  await tx.update(bots).set({ memoryClearVersion: sql`${bots.memoryClearVersion} + 1` }).where(and(
    eq(bots.id, scope.botId), eq(bots.userId, scope.userId),
    sql`not exists (select 1 from ${botMemories} where ${ownedBy(scope)})`,
  ));
}

/** LIKE pattern for `text` as a literal substring. */
function containsPattern(text: string): string {
  return `%${text.replace(/[\\%_]/g, (char) => `\\${char}`)}%`;
}

/**
 * search_memories: memories sharing any word with `query` (FTS, `simple` config so every language
 * tokenizes the same), best match first; when no word matches, memories containing the query as
 * text (a part of a word, say). At most BOT_MEMORY_SEARCH_LIMIT.
 */
export async function searchBotMemories(db: Db | DbTransaction, input: BotScope & { query: string; limit?: number }): Promise<BotMemoryRow[]> {
  const query = input.query.trim();
  if (!query) return [];
  const limit = Math.min(Math.max(input.limit ?? BOT_MEMORY_SEARCH_LIMIT, 1), BOT_MEMORY_SEARCH_LIMIT);
  // plainto_tsquery joins the words with &; any word should match, so they are joined with | instead.
  const anyWord = sql`replace(plainto_tsquery('simple'::regconfig, normalize(${query}::text, NFC))::text, '&', '|')::tsquery`;
  const vector = botMemorySearchVector(botMemories.text);
  const ranked = await db.select().from(botMemories)
    .where(and(ownedBy(input), sql`${vector} @@ ${anyWord}`))
    .orderBy(sql`ts_rank(${vector}, ${anyWord}) desc`, desc(botMemories.createdAt))
    .limit(limit);
  if (ranked.length > 0) return ranked;
  return db.select().from(botMemories)
    .where(and(ownedBy(input), sql`normalize(${botMemories.text}, NFC) ilike normalize(${containsPattern(query)}::text, NFC)`))
    .orderBy(desc(botMemories.createdAt))
    .limit(limit);
}

/** `host` and the domains above it, down to two labels: a.b.example.com → [a.b.example.com, b.example.com, example.com]. */
export function siteLookupHosts(host: string): string[] {
  const labels = host.split(".");
  const hosts: string[] = [];
  for (let start = 0; labels.length - start >= 2; start += 1) hosts.push(labels.slice(start).join("."));
  return hosts;
}

/**
 * The memories about a website the bot opened (attached to the browser result): those kept under
 * its host or a domain above it, the most specific host first. Essential ones are left out, since
 * every turn has them already. At most SITE_MEMORY_LIMIT.
 */
export async function botMemoriesForSite(db: Db | DbTransaction, input: BotScope & { host: string }): Promise<BotMemoryRow[]> {
  const hosts = siteLookupHosts(input.host);
  if (hosts.length === 0) return [];
  return db.select().from(botMemories)
    .where(and(ownedBy(input), eq(botMemories.inclusion, "searchable"), inArray(botMemories.site, hosts)))
    .orderBy(sql`char_length(${botMemories.site}) desc`, desc(botMemories.updatedAt))
    .limit(SITE_MEMORY_LIMIT);
}

// ---- The bot's own changes, held until its turn completes ----

export type BotMemoryChangeRow = typeof botMemoryChanges.$inferSelect;
type RunScope = { userId: string; threadId: string; runId: string };

function memoryState(row: BotMemoryRow): MemoryState {
  return { id: row.id, text: row.text, inclusion: row.inclusion, site: row.site, userControlled: row.userControlled, version: row.updatedAt.getTime() };
}

function stagedChange(row: BotMemoryChangeRow): StagedMemoryChange {
  const site = row.setsSite ? { site: row.site } : {};
  const inclusion = row.inclusion ? { inclusion: row.inclusion } : {};
  if (row.action === "add") return { action: "add", memoryId: row.memoryId, text: row.text!, ...inclusion, ...site };
  const baseVersion = row.baseUpdatedAt?.getTime() ?? null;
  if (row.action === "forget") return { action: "forget", memoryId: row.memoryId, baseVersion };
  return { action: "edit", memoryId: row.memoryId, baseVersion, ...(row.text ? { text: row.text } : {}), ...inclusion, ...site };
}

function runChanges(db: Db | DbTransaction, scope: Pick<RunScope, "userId" | "runId">): Promise<BotMemoryChangeRow[]> {
  return db.select().from(botMemoryChanges)
    .where(and(eq(botMemoryChanges.userId, scope.userId), eq(botMemoryChanges.runId, scope.runId)))
    .orderBy(asc(botMemoryChanges.createdAt), asc(botMemoryChanges.id));
}

/** The bot's memories as its running turn sees them: the stored ones with this run's changes applied. */
export interface BotMemoryView extends AppliedMemoryChanges {
  limit: number;
  /** The stored memories, by id. */
  stored: Map<string, BotMemoryRow>;
}

async function viewWith(db: Db | DbTransaction, scope: BotScope & { runId: string }, limit: number, extra: readonly StagedMemoryChange[] = []): Promise<BotMemoryView> {
  const [rows, changes] = await Promise.all([listBotMemories(db, scope), runChanges(db, scope)]);
  const applied = applyMemoryChanges(rows.map(memoryState), [...changes.map(stagedChange), ...extra], limit);
  return { ...applied, limit, stored: new Map(rows.map((row) => [row.id, row])) };
}

/** The view of the bot's memory for its running turn; undefined when the bot is not the user's. */
export async function botMemoryView(db: Db, scope: BotScope & { runId: string }): Promise<BotMemoryView | undefined> {
  const [bot] = await db.select({ memoryLimit: bots.memoryLimit }).from(bots).where(and(eq(bots.id, scope.botId), eq(bots.userId, scope.userId)));
  return bot ? viewWith(db, scope, bot.memoryLimit) : undefined;
}

/** A change as the bot asks for it; the version it edits is filled in from what is stored. */
export type BotMemoryRequest =
  | { action: "add"; text: string; inclusion?: BotMemoryInclusion | undefined; site?: string | null | undefined }
  | { action: "edit"; memoryId: string; text?: string | undefined; inclusion?: BotMemoryInclusion | undefined; site?: string | null | undefined }
  | { action: "forget"; memoryId: string };

export type StageBotMemoryResult =
  | { status: "applied" | "replayed"; memoryId: string; view: BotMemoryView }
  | { status: Exclude<MemoryChangeStatus, "applied">; memoryId: string; view: BotMemoryView }
  | { status: "bot_not_found" };

/**
 * Holds one change of the bot's running turn, checked against its memory as the turn sees it; a
 * change that would not apply is not held. A retried tool call (same call id) holds nothing more.
 */
export async function stageBotMemoryChange(db: Db | DbTransaction, input: BotScope & RunScope & { toolCallId: string; request: BotMemoryRequest }): Promise<StageBotMemoryResult> {
  return db.transaction(async (tx) => {
    const bot = await lockBot(tx, input);
    if (!bot) return { status: "bot_not_found" };
    const [prior] = await tx.select().from(botMemoryChanges).where(and(
      eq(botMemoryChanges.userId, input.userId), eq(botMemoryChanges.runId, input.runId), eq(botMemoryChanges.toolCallId, input.toolCallId),
    ));
    if (prior) return { status: "replayed", memoryId: prior.memoryId, view: await viewWith(tx, input, bot.memoryLimit) };
    const before = await viewWith(tx, input, bot.memoryLimit);
    const { request } = input;
    const memoryId = request.action === "add" ? crypto.randomUUID() : request.memoryId;
    const stored = before.stored.get(memoryId);
    // An existing memory is changed as it is stored now; one added this turn has no version yet.
    const baseVersion = stored && !before.added.has(memoryId) ? stored.updatedAt.getTime() : null;
    const change: StagedMemoryChange = request.action === "add" ? { ...request, memoryId } : { ...request, baseVersion };
    const view = await viewWith(tx, input, bot.memoryLimit, [change]);
    const status = view.statuses.at(-1)!;
    if (status !== "applied") {
      const existing = status === "duplicate" && request.action === "add"
        ? before.memories.find((memory) => memory.text.toLowerCase() === request.text.trim().toLowerCase())?.id : undefined;
      return { status, memoryId: existing ?? memoryId, view: before };
    }
    await tx.insert(botMemoryChanges).values({
      userId: input.userId, botId: input.botId, threadId: input.threadId, runId: input.runId, toolCallId: input.toolCallId,
      action: request.action, memoryId,
      text: "text" in request && request.text !== undefined ? request.text.trim() : null,
      inclusion: "inclusion" in request ? request.inclusion ?? null : null,
      setsSite: "site" in request && request.site !== undefined, site: "site" in request ? request.site ?? null : null,
      baseUpdatedAt: baseVersion === null ? null : stored!.updatedAt,
    });
    return { status, memoryId, view };
  });
}

/**
 * Applies the run's held changes to the bot's memory, in the transaction that completes the run,
 * and logs what changed on the thread (BOT_MEMORY_CHANGED_EVENT). A change that no longer applies
 * (the person edited that memory meanwhile, or it no longer fits) is dropped.
 */
export async function commitBotMemoryChanges(tx: DbTransaction, scope: RunScope & MemorySync & { finishedAt: Date }): Promise<BotMemoryChange[]> {
  const rows = await runChanges(tx, scope);
  if (rows.length === 0) return [];
  await discardRunMemoryChanges(tx, scope);
  const botScope = { userId: scope.userId, botId: rows[0]!.botId };
  const bot = await lockBot(tx, botScope);
  if (!bot) return [];
  const stored = await listBotMemories(tx, botScope);
  const applied = applyMemoryChanges(stored.map(memoryState), rows.map(stagedChange), bot.memoryLimit);
  const sourceOf = new Map(rows.filter((row) => row.action === "add").map((row) => [row.memoryId, row.toolCallId]));
  return persistBotMemoryChanges(tx, { ...scope, ...botScope }, applied, "automatic", sourceOf);
}

/** Keep PostgreSQL timestamp precision so two writes in one millisecond are still distinct. */
export function listReviewMemories(db: DbTransaction, scope: BotScope) {
  return db.select({ ...getTableColumns(botMemories), reviewVersion: sql<string>`${botMemories.updatedAt}::text` })
    .from(botMemories).where(ownedBy(scope)).orderBy(desc(botMemories.createdAt), desc(botMemories.id));
}

export async function commitReviewedMemories(tx: DbTransaction, scope: BotScope & MemorySync & { threadId: string; runId: string }, input: {
  clearVersion: number;
  versions: ReadonlyMap<string, string>;
  requests: readonly BotMemoryRequest[];
}): Promise<void> {
  const bot = await lockBot(tx, scope);
  if (!bot || bot.archivedAt || bot.memoryReviewInterval === 0 || bot.memoryClearVersion !== input.clearVersion) return;
  const stored = await listReviewMemories(tx, scope);
  const byId = new Map(stored.map((row) => [row.id, row]));
  const staged = input.requests.flatMap((request): StagedMemoryChange[] => {
    if (request.action === "add") return [{ ...request, memoryId: crypto.randomUUID() }];
    const row = byId.get(request.memoryId);
    if (!row || input.versions.get(row.id) !== row.reviewVersion || redactCliOutput(row.text) !== row.text) return [];
    if (request.action === "edit" && (request.text ?? row.text) === row.text
      && (request.inclusion ?? row.inclusion) === row.inclusion && (request.site === undefined || request.site === row.site)) return [];
    return [{ ...request, baseVersion: row.updatedAt.getTime() }];
  });
  const applied = applyMemoryChanges(stored.map(memoryState), staged, bot.memoryLimit);
  await persistBotMemoryChanges(tx, scope, applied, "review");
}

async function persistBotMemoryChanges(
  tx: DbTransaction,
  scope: BotScope & MemorySync & { threadId: string; runId: string; finishedAt?: Date },
  applied: AppliedMemoryChanges,
  origin: "automatic" | "review",
  sourceOf?: ReadonlyMap<string, string>,
): Promise<BotMemoryChange[]> {
  const botScope = { userId: scope.userId, botId: scope.botId };
  const additions = applied.memories.filter((memory) => applied.added.has(memory.id));
  if (additions.length > 0) {
    await tx.insert(botMemories).values(additions.map((memory) => ({
      id: memory.id, ...botScope, text: memory.text, origin, inclusion: memory.inclusion, site: memory.site,
      sourceThreadId: scope.threadId, sourceRunId: origin === "automatic" ? scope.runId : null, sourceToolCallId: sourceOf?.get(memory.id) ?? null,
    })));
  }
  for (const memory of applied.memories.filter((entry) => applied.edited.has(entry.id))) {
    await tx.update(botMemories).set({ text: memory.text, inclusion: memory.inclusion, site: memory.site, updatedAt: sql`clock_timestamp()` })
      .where(and(ownedBy(botScope), eq(botMemories.id, memory.id), eq(botMemories.userControlled, false)));
  }
  if (applied.forgotten.size > 0) {
    await tx.delete(botMemories).where(and(ownedBy(botScope), inArray(botMemories.id, [...applied.forgotten]), eq(botMemories.userControlled, false)));
    if (applied.memories.length === 0) await markMemoryClearedIfEmpty(tx, botScope);
  }
  if (scope.semanticMemoryEnabled) {
    for (const { memoryId } of applied.changes) await stageBotMemorySync(tx, { ...botScope, memoryId });
  }
  if (applied.changes.length > 0) {
    await insertEvents(tx, {
      threadId: scope.threadId, createdAt: scope.finishedAt,
      events: [{ type: "CUSTOM", payload: { type: "CUSTOM", name: BOT_MEMORY_CHANGED_EVENT, value: {
        runId: scope.runId, changes: applied.changes, ...(origin === "review" ? { origin } : {}),
      } } }],
    });
  }
  return applied.changes;
}

/** Drops the run's held changes: it ended without completing. */
export async function discardRunMemoryChanges(tx: Db | DbTransaction, scope: Pick<RunScope, "userId" | "runId">): Promise<void> {
  await tx.delete(botMemoryChanges).where(and(eq(botMemoryChanges.userId, scope.userId), eq(botMemoryChanges.runId, scope.runId)));
}

/** Drops the held changes of every run that has ended, however it ended (a run settled by recovery, say). */
export async function discardEndedRunMemoryChanges(db: Db): Promise<number> {
  const ended = await db.delete(botMemoryChanges).where(sql`exists (
    select 1 from ${runs} where ${runs.threadId} = ${botMemoryChanges.threadId} and ${runs.id} = ${botMemoryChanges.runId}
      and ${inArray(runs.status, [...TERMINAL_RUN_STATUSES])}
  )`).returning({ id: botMemoryChanges.id });
  return ended.length;
}

// ---- The saved-memory block a turn carries ----

/**
 * The bot's memory context for a turn in the thread (its essential memories, redacted, within the
 * budget) and the one that thread's session already holds. Undefined when the bot or thread is not
 * the user's.
 */
export async function loadTurnMemoryContext(db: Db | DbTransaction, scope: BotScope & { threadId: string }): Promise<{ current: MemoryContext; delivered: MemoryContext | null } | undefined> {
  const [[bot], [thread], rows] = await Promise.all([
    db.select({ memoryLimit: bots.memoryLimit }).from(bots).where(and(eq(bots.id, scope.botId), eq(bots.userId, scope.userId))),
    db.select({ delivered: threads.memoryDelivered }).from(threads).where(and(eq(threads.id, scope.threadId), eq(threads.userId, scope.userId))),
    listBotMemories(db, scope),
  ]);
  if (!bot || !thread) return undefined;
  const essential = rows.filter((row) => row.inclusion === "essential");
  const delivered = MemoryContextSchema.safeParse(thread.delivered);
  return { current: memoryContext(essential, rows.length, bot.memoryLimit), delivered: delivered.success ? delivered.data : null };
}

/** Records the block the thread's session now holds; null makes the next turn send all of it. */
export async function setThreadMemoryDelivered(db: Db | DbTransaction, scope: { userId: string; threadId: string; delivered: MemoryContext | null }): Promise<void> {
  await db.update(threads).set({ memoryDelivered: scope.delivered })
    .where(and(eq(threads.id, scope.threadId), eq(threads.userId, scope.userId)));
}

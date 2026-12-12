import { actorAccessCondition, lockActorAccess } from "./actor-access.ts";
import { and, asc, cosineDistance, eq, exists, isNull, notExists, sql } from "drizzle-orm";
import { type JobReceipt, MEMORY_EMBEDDING_MAX_DIMENSION } from "@ownbot/contracts";
import type { Db, DbTransaction } from "../client.ts";
import { botMemories, botMemoryEmbeddings, bots, users } from "../schema.ts";
import { lockCurrentBackgroundJob, stageBackgroundJob } from "./job-outbox.ts";

type BotScope = { userId: string; botId: string };
type MemoryScope = BotScope & { memoryId: string };
type Model = { modelId: string; dimension: number };

const hash = sql<string>`encode(sha256(convert_to(${botMemories.text}, 'UTF8')), 'hex')`;
const memoryJoin = and(
  eq(botMemoryEmbeddings.userId, botMemories.userId),
  eq(botMemoryEmbeddings.botId, botMemories.botId),
  eq(botMemoryEmbeddings.memoryId, botMemories.id),
);
const botJoin = and(eq(bots.userId, botMemories.userId), eq(bots.id, botMemories.botId));
const activeBot = (scope: BotScope) => and(eq(bots.userId, scope.userId), eq(bots.id, scope.botId), isNull(bots.archivedAt));
const source = (scope: MemoryScope) => and(
  eq(botMemories.userId, scope.userId), eq(botMemories.botId, scope.botId), eq(botMemories.id, scope.memoryId),
);
const indexedBot = (scope: BotScope) => and(eq(botMemoryEmbeddings.userId, scope.userId), eq(botMemoryEmbeddings.botId, scope.botId));
const indexedMemory = (scope: MemoryScope) => and(indexedBot(scope), eq(botMemoryEmbeddings.memoryId, scope.memoryId));
const current = (model: Model) => and(
  eq(botMemoryEmbeddings.modelId, model.modelId),
  eq(botMemoryEmbeddings.dimension, model.dimension),
  eq(botMemoryEmbeddings.contentHash, hash),
);

export async function stageBotMemorySync(tx: DbTransaction, scope: BotScope & { memoryId?: string }): Promise<void> {
  const { userId, botId, memoryId } = scope;
  await stageBackgroundJob(tx, { job: { name: "memory.sync", payload: { userId, botId, ...(memoryId ? { memoryId } : {}) } }, availableAt: new Date() });
}

/** On enablement or a model change, index the committed memories already in the source store. */
export async function stageMissingBotMemoryEmbeddings(db: Db, model: Model): Promise<void> {
  const missing = await db.select({ userId: botMemories.userId, botId: botMemories.botId, memoryId: botMemories.id })
    .from(botMemories).innerJoin(bots, botJoin)
    .leftJoin(botMemoryEmbeddings, and(memoryJoin, current(model)))
    .where(and(isNull(bots.archivedAt), isNull(botMemoryEmbeddings.memoryId), actorAccessCondition(botMemories.userId)));
  for (const scope of missing) {
    await db.transaction(async (tx) => {
      // The outbox references the user, who may have been deleted since the scan.
      const [user] = await tx.select({ id: users.id }).from(users).where(eq(users.id, scope.userId)).for("key share");
      if (user && await lockActorAccess(tx, scope.userId)) await stageBotMemorySync(tx, scope);
    });
  }
}

export async function loadBotMemoryEmbeddingSource(db: Db, scope: MemoryScope, model: Model) {
  const [row] = await db.select({ text: botMemories.text, contentHash: hash, current: botMemoryEmbeddings.memoryId })
    .from(botMemories).innerJoin(bots, botJoin)
    .leftJoin(botMemoryEmbeddings, and(memoryJoin, current(model)))
    .where(and(source(scope), isNull(bots.archivedAt), actorAccessCondition(scope.userId)));
  return row;
}

function indexVector(embedding: number[]): number[] {
  const magnitude = Math.hypot(...embedding);
  const unit = embedding.map((value) => value / magnitude);
  return unit.concat(new Array<number>(MEMORY_EMBEDDING_MAX_DIMENSION - unit.length).fill(0));
}

export async function storeBotMemoryEmbedding(db: Db, scope: MemoryScope, input: Model & {
  contentHash: string;
  embedding: number[];
  receipt?: JobReceipt;
}): Promise<void> {
  await db.transaction(async (tx) => {
    if (!await lockActorAccess(tx, scope.userId)) return;
    // Keep the source stable during the write. Other memory writes take the bot lock first.
    const [bot] = await tx.select({ id: bots.id }).from(bots).where(activeBot(scope)).for("share");
    if (!bot) return;
    const [row] = await tx.select({ contentHash: hash }).from(botMemories).where(source(scope)).for("update");
    if (row?.contentHash !== input.contentHash) return;
    if (input.receipt && !await lockCurrentBackgroundJob(tx, input.receipt)) return;
    const { modelId, dimension, contentHash } = input;
    const fields = { modelId, dimension, contentHash, embedding: indexVector(input.embedding) };
    await tx.insert(botMemoryEmbeddings).values({ ...scope, ...fields })
      .onConflictDoUpdate({ target: [botMemoryEmbeddings.userId, botMemoryEmbeddings.botId, botMemoryEmbeddings.memoryId], set: fields });
  });
}

export async function forgetBotMemoryEmbedding(db: Db, scope: MemoryScope): Promise<void> {
  // Source deletes already cascade. Replaying the job cannot remove a live memory's vector.
  const live = db.select({ id: botMemories.id }).from(botMemories).where(source(scope));
  await db.delete(botMemoryEmbeddings).where(and(indexedMemory(scope), notExists(live)));
}

export async function hasBotMemoryEmbeddings(db: DbTransaction, scope: BotScope): Promise<boolean> {
  const [row] = await db.select({ id: botMemoryEmbeddings.memoryId }).from(botMemoryEmbeddings).where(indexedBot(scope)).limit(1);
  return row !== undefined;
}

export async function purgeBotMemoryEmbeddings(db: Db, scope: BotScope): Promise<void> {
  // Clear already cascades; a late clear job must leave memories added since the clear alone.
  const live = db.select({ id: bots.id }).from(bots).where(activeBot(scope));
  await db.delete(botMemoryEmbeddings).where(and(indexedBot(scope), notExists(live)));
}

export function recallBotMemoryEmbeddings(db: Db, scope: BotScope, input: Model & { embedding: number[]; limit: number }) {
  const distance = cosineDistance(botMemoryEmbeddings.embedding, indexVector(input.embedding));
  const live = db.select({ id: bots.id }).from(bots).where(activeBot(scope));
  return db.select({
    memoryId: botMemories.id, text: botMemories.text, inclusion: botMemories.inclusion,
    score: sql<number>`1 - (${distance})`.mapWith(Number),
  }).from(botMemoryEmbeddings).innerJoin(botMemories, memoryJoin)
    .where(and(indexedBot(scope), exists(live), current(input)))
    // Each bot has at most 200 memories. Adding zero forces exact ordering within the scope.
    .orderBy(sql`(${distance}) + 0`, asc(botMemories.id)).limit(input.limit);
}

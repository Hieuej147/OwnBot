import { botAccessCondition } from "./host-access.ts";
import { randomUUID } from "node:crypto";
import { ATTACHMENTS_MAX_COUNT, CHAT_UPLOAD_OPERATION_PREFIX, HTML_PAGE_OPERATION_PREFIX, TASK_LIST_FILE_LIMIT, type Attachment, type RunLease, type RunScope } from "@ownbot/contracts";
import { and, asc, desc, eq, getTableColumns, inArray, like, lte, notLike, sql } from "drizzle-orm";
import type { Db, DbTransaction } from "../client.ts";
import { artifacts, bots, channels, runs, threads } from "../schema.ts";
import { ArtifactError } from "./artifact-media.ts";
import { hasRunLease, RunLeaseLostError } from "./run-fence.ts";

export * from "./artifact-media.ts";

export function getArtifact(db: Db | DbTransaction, userId: string, id: string) {
  return getArtifacts(db, userId, [id]).then(([row]) => row);
}

export function getArtifacts(db: Db | DbTransaction, userId: string, ids: string[]) {
  return db.select(getTableColumns(artifacts)).from(artifacts).innerJoin(bots, eq(bots.id, artifacts.botId))
    .where(and(eq(artifacts.userId, userId), inArray(artifacts.id, ids), botAccessCondition(userId)));
}

export function getArtifactByOperation(db: Db | DbTransaction, userId: string, operationKey: string) {
  return db.select().from(artifacts).where(and(eq(artifacts.userId, userId), eq(artifacts.operationKey, operationKey))).then(([row]) => row);
}

const REPLY_ATTACHMENT_PREFIX = "reply-attachment:";

export function replyAttachmentOperationKey(effectId: string, index: number): string {
  return `${REPLY_ATTACHMENT_PREFIX}${effectId}:${index}`;
}

export function listReplyAttachments(db: Db | DbTransaction, scope: RunScope, effectId?: string): Promise<Attachment[]> {
  const prefix = effectId ? `${REPLY_ATTACHMENT_PREFIX}${effectId}:` : REPLY_ATTACHMENT_PREFIX;
  return db.select({ artifactId: artifacts.id, name: artifacts.name, mediaType: artifacts.mediaType, sizeBytes: artifacts.sizeBytes })
    .from(artifacts).where(and(eq(artifacts.userId, scope.userId), eq(artifacts.sourceThreadId, scope.threadId),
      eq(artifacts.sourceRunId, scope.runId), like(artifacts.operationKey, `${prefix}%`)))
    .orderBy(asc(artifacts.createdAt), asc(artifacts.operationKey));
}

const attachmentColumns = { artifactId: artifacts.id, name: artifacts.name, mediaType: artifacts.mediaType, sizeBytes: artifacts.sizeBytes };

export function listThreadArtifacts(db: Db, scope: { userId: string; threadId: string }): Promise<Attachment[]> {
  return db.select(attachmentColumns)
    .from(artifacts).innerJoin(bots, eq(bots.id, artifacts.botId))
    .where(and(eq(artifacts.userId, scope.userId), eq(artifacts.sourceThreadId, scope.threadId), botAccessCondition(scope.userId)))
    .orderBy(desc(artifacts.createdAt), desc(artifacts.id));
}

/** Latest version produced in each task, with the count computed before limiting its preview. */
export async function listTaskFileSummaries(db: Db, userId: string, threadIds: string[]) {
  const summaries = new Map<string, { files: Attachment[]; total: number }>();
  if (!threadIds.length) return summaries;

  const latest = db.selectDistinctOn([artifacts.sourceThreadId, artifacts.familyId], {
    ...attachmentColumns, threadId: artifacts.sourceThreadId, createdAt: artifacts.createdAt,
  }).from(artifacts).innerJoin(bots, eq(bots.id, artifacts.botId)).where(and(
    eq(artifacts.userId, userId), inArray(artifacts.sourceThreadId, threadIds), botAccessCondition(userId),
    notLike(artifacts.operationKey, `${CHAT_UPLOAD_OPERATION_PREFIX}%`),
  )).orderBy(artifacts.sourceThreadId, artifacts.familyId, desc(artifacts.version)).as("latest_task_files");

  const { artifactId, name, mediaType, sizeBytes, threadId, createdAt } = latest;
  const ranked = db.select({
    artifactId, name, mediaType, sizeBytes, threadId,
    total: sql<number>`count(*) over (partition by ${threadId})::int`.as("file_count"),
    rank: sql<number>`row_number() over (partition by ${threadId} order by ${createdAt} desc, ${artifactId} desc)`.as("file_rank"),
  }).from(latest).as("ranked_task_files");
  const rows = await db.select({
    artifactId: ranked.artifactId, name: ranked.name, mediaType: ranked.mediaType, sizeBytes: ranked.sizeBytes,
    threadId: ranked.threadId, total: ranked.total,
  }).from(ranked).where(lte(ranked.rank, TASK_LIST_FILE_LIMIT)).orderBy(ranked.rank);

  for (const { threadId, total, ...file } of rows) {
    if (!threadId) continue;
    const summary = summaries.get(threadId) ?? { files: [], total };
    summary.files.push(file);
    summaries.set(threadId, summary);
  }
  return summaries;
}

/**
 * A page of the newest version of each file the user can open, newest first, without HTML pages drawn in chats. `cursor` is the last id of the
 * previous page; an id the user cannot see starts nothing. One more row than `limit` says another page exists.
 */
export function listLibraryArtifacts(db: Db, input: { userId: string; limit: number; cursor?: string; botId?: string; madeByBots: boolean }) {
  const visible = and(
    eq(artifacts.userId, input.userId), eq(artifacts.pendingChatUpload, false), botAccessCondition(input.userId),
    input.botId ? eq(artifacts.botId, input.botId) : undefined,
    // Pages a bot drew in a chat stay with their message.
    notLike(artifacts.operationKey, `${HTML_PAGE_OPERATION_PREFIX}%`),
    input.madeByBots ? notLike(artifacts.operationKey, `${CHAT_UPLOAD_OPERATION_PREFIX}%`) : undefined,
    sql`not exists (select 1 from artifacts newer where newer.family_id = ${artifacts.familyId} and newer.version > ${artifacts.version})`,
  );
  const after = input.cursor ? sql`(${artifacts.createdAt}, ${artifacts.id}) < (
    select last.created_at, last.id from artifacts last where last.id = ${input.cursor} and last.user_id = ${input.userId}
  )` : undefined;
  return db.select({ ...getTableColumns(artifacts) }).from(artifacts).innerJoin(bots, eq(bots.id, artifacts.botId))
    .where(and(visible, after)).orderBy(desc(artifacts.createdAt), desc(artifacts.id)).limit(input.limit + 1);
}

export type ArtifactVersionInput = {
  id?: string;
  userId: string; botId: string; channelId: string | null; operationKey: string; name: string;
  source?: { threadId: string; runId: string; toolCallId: string };
  lease?: RunLease;
  signal?: AbortSignal;
  mediaType: Attachment["mediaType"]; sizeBytes: number; sha256: string; storageKey: string;
};

function retryable(error: unknown): boolean {
  const cause = (error as { cause?: unknown } | null)?.cause ?? error;
  const { code, constraint_name } = (cause ?? {}) as { code?: string; constraint_name?: string };
  return (code === "23505" && ["artifacts_family_version_unique", "artifacts_family_name_unique", "artifacts_user_operation_unique"].includes(constraint_name ?? "")) ||
    (code === "23503" && constraint_name === "artifacts_family_fk");
}

/** Persist a message's versions together. Lock all its families in a consistent order. */
export async function insertArtifactVersions(db: Db | DbTransaction, userId: string, inputs: ArtifactVersionInput[]) {
  if (!inputs.length) return [];
  if (inputs.some((input) => input.userId !== userId)) throw new ArtifactError("not_found");
  const families = inputs.map(({ botId, channelId, name }) =>
    sql`(${`artifact-family:${userId}\x1f${botId}\x1f${channelId ?? ""}\x1f`}::text, ${name}::text)`);
  for (let attempt = 1; ; attempt++) {
    try {
      return await db.transaction(async (tx) => {
        await tx.execute(sql`select pg_advisory_xact_lock_shared(hashtextextended(${`artifact-user:${userId}`}, 0))`);
        const locks = await tx.execute<{ key: string }>(sql`
          select distinct hashtextextended(prefix || lower(name), 0)::text as key
          from (values ${sql.join(families, sql`, `)}) families(prefix, name) order by key
        `);
        for (const { key } of locks) await tx.execute(sql`select pg_advisory_xact_lock(${key}::bigint)`);
        const rows = [];
        for (const input of inputs) rows.push(await insertVersion(tx, input));
        return rows;
      });
    } catch (error) {
      if (attempt >= 5 || !retryable(error)) throw error;
    }
  }
}

async function insertVersion(tx: DbTransaction, input: ArtifactVersionInput) {
  const { userId, botId, channelId, operationKey, name, source, lease } = input;
  const prior = await getArtifactByOperation(tx, userId, operationKey);
  if (prior) return prior;
  const [bot] = await tx.select({ id: bots.id }).from(bots).where(and(eq(bots.id, botId), botAccessCondition(userId))).for("key share");
  const [channel] = channelId ? await tx.select({ id: channels.id }).from(channels).where(and(eq(channels.id, channelId), eq(channels.userId, userId))).for("key share") : [];
  if (!bot || (channelId && !channel)) throw new ArtifactError("not_found");
  if (source) {
    const [run] = await tx.select({ id: runs.id }).from(runs).innerJoin(threads, eq(threads.id, runs.threadId)).where(and(
      eq(runs.threadId, source.threadId), eq(runs.id, source.runId), eq(threads.userId, userId), eq(threads.botId, botId),
    ));
    if (!run) throw new ArtifactError("not_found");
  }
  const chatUpload = operationKey.startsWith(CHAT_UPLOAD_OPERATION_PREFIX);
  const [latest] = chatUpload ? [] : await tx.select({ familyId: artifacts.familyId, version: artifacts.version }).from(artifacts).where(and(
    eq(artifacts.userId, userId), eq(artifacts.botId, botId),
    sql`${artifacts.channelId} is not distinct from ${channelId}::uuid`, sql`lower(${artifacts.name}) = lower(${name}::text)`,
    notLike(artifacts.operationKey, `${CHAT_UPLOAD_OPERATION_PREFIX}%`),
  )).orderBy(desc(artifacts.version)).limit(1);
  input.signal?.throwIfAborted();
  if (lease && (lease.userId !== userId || lease.threadId !== source?.threadId || lease.runId !== source?.runId ||
    !(await hasRunLease(tx, lease, { allowStop: false })))) throw new RunLeaseLostError();
  if (operationKey.startsWith(REPLY_ATTACHMENT_PREFIX)) {
    if (!lease) throw new RunLeaseLostError();
    // The run lease locks the run row, serializing this cap across parallel tool calls.
    const replay = await getArtifactByOperation(tx, userId, operationKey);
    if (replay) return replay;
    if ((await listReplyAttachments(tx, lease)).length >= ATTACHMENTS_MAX_COUNT) throw new ArtifactError("too_many_files");
  }
  const id = input.id ?? randomUUID();
  const [row] = await tx.insert(artifacts).values({
    id, userId, familyId: latest?.familyId ?? id, version: (latest?.version ?? 0) + 1, botId, channelId,
    name, mediaType: input.mediaType, sizeBytes: input.sizeBytes, sha256: input.sha256, storageKey: input.storageKey, operationKey,
    pendingChatUpload: chatUpload,
    sourceThreadId: source?.threadId, sourceRunId: source?.runId, sourceToolCallId: source?.toolCallId,
  }).returning();
  input.signal?.throwIfAborted();
  return row!;
}

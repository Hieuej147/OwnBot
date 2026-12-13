import { CHAT_UPLOAD_OPERATION_PREFIX, type Attachment } from "@ownbot/contracts";
import { and, eq, getTableColumns, inArray, like, lt, notExists, sql } from "drizzle-orm";
import type { Db, DbTransaction } from "../client.ts";
import { artifacts, bots, chatQueue } from "../schema.ts";
import { ArtifactError } from "./artifact-media.ts";
import { botAccessCondition } from "./host-access.ts";

export function chatUploadOperationKey(botId: string, uploadId: string): string {
  return `${CHAT_UPLOAD_OPERATION_PREFIX}${botId}:${uploadId}`;
}

export function attachmentFromArtifact({ id, name, mediaType, sizeBytes }: typeof artifacts.$inferSelect): Attachment {
  return { artifactId: id, name, mediaType, sizeBytes };
}

export async function resolveChatAttachments(db: Db | DbTransaction, userId: string, botId: string, ids: string[], lock = false) {
  if (!ids.length) return [];
  const query = db.select(getTableColumns(artifacts)).from(artifacts).innerJoin(bots, eq(bots.id, artifacts.botId))
    .where(and(eq(artifacts.userId, userId), eq(artifacts.botId, botId), inArray(artifacts.id, ids),
      like(artifacts.operationKey, `${CHAT_UPLOAD_OPERATION_PREFIX}%`), botAccessCondition(userId))).orderBy(artifacts.id);
  const rows = lock ? await query.for("update", { of: artifacts }) : await query;
  const byId = new Map(rows.map((row) => [row.id, attachmentFromArtifact(row)]));
  if (rows.length !== ids.length) throw new ArtifactError("not_found");
  return ids.map((id) => byId.get(id)!);
}

export async function keepChatAttachments(tx: DbTransaction, userId: string, botId: string, attachments: readonly Attachment[]) {
  const ids = [...new Set(attachments.map(({ artifactId }) => artifactId))];
  if (!ids.length) return;
  await resolveChatAttachments(tx, userId, botId, ids, true);
  await tx.update(artifacts).set({ pendingChatUpload: false })
    .where(and(eq(artifacts.userId, userId), eq(artifacts.botId, botId), inArray(artifacts.id, ids)));
}

function noQueuedReference(db: Db | DbTransaction, userId: string | typeof artifacts.userId = artifacts.userId,
  id: string | typeof artifacts.id = artifacts.id) {
  return notExists(db.select({ id: chatQueue.id }).from(chatQueue).where(and(
    eq(chatQueue.userId, userId), inArray(chatQueue.status, ["queued", "steering"]),
    sql`${chatQueue.attachments} @> jsonb_build_array(jsonb_build_object('artifactId', ${id}::text))`,
  )));
}

export function listExpiredChatUploads(db: Db, cutoff: Date) {
  return db.select({ id: artifacts.id, userId: artifacts.userId }).from(artifacts)
    .where(and(eq(artifacts.pendingChatUpload, true), lt(artifacts.createdAt, cutoff), noQueuedReference(db)))
    .orderBy(artifacts.createdAt, artifacts.id).limit(100);
}

export function removePendingChatUpload(db: Db, scope: { userId: string } & ({ id: string } | { operationKey: string }),
  remove: (blob: { userId: string; storageKey: string }) => Promise<void>) {
  return db.transaction(async (tx) => {
    const key = and(eq(artifacts.userId, scope.userId), "id" in scope ? eq(artifacts.id, scope.id) : eq(artifacts.operationKey, scope.operationKey),
      eq(artifacts.pendingChatUpload, true));
    const [row] = await tx.select().from(artifacts).where(key).for("update");
    if (!row) return false;
    // A queue insertion takes the same row lock before recording its reference.
    const [deleted] = await tx.delete(artifacts).where(and(key, noQueuedReference(tx, row.userId, row.id))).returning();
    if (!deleted) return false;
    await remove({ userId: row.userId, storageKey: row.storageKey });
    return true;
  });
}

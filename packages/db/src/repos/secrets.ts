import { actorAccessCondition } from "./actor-access.ts";
import { and, asc, eq, sql } from "drizzle-orm";
import { SECRETS_PER_USER_MAX } from "@ownbot/contracts";
import type { Db, DbTransaction } from "../client.ts";
import { type SecretRow, botIntegrations, bots, mcpMemberCredentials, mcpServers, secretKeyCanary, secrets, users, voiceSettings, websiteLogins } from "../schema.ts";
import { insertAuditEvent } from "./audit.ts";

export type SecretMetadataRow = Pick<SecretRow, "id" | "name" | "createdAt" | "updatedAt">;

const metadataColumns = { id: secrets.id, name: secrets.name, createdAt: secrets.createdAt, updatedAt: secrets.updatedAt };

/** The audit row of one change, in its transaction: names only, never a value or sealed bytes. */
async function auditSecretChange(
  tx: DbTransaction,
  input: { userId: string; action: "secret.create" | "secret.rotate" | "secret.delete"; secretId: string; secretName: string },
): Promise<void> {
  await insertAuditEvent(tx, {
    userId: input.userId,
    botId: null,
    threadId: null,
    runId: null,
    toolCallId: null,
    initiatorKind: "person",
    eventType: "secret.changed",
    action: input.action,
    intent: "write",
    target: { secretId: input.secretId, secretName: input.secretName },
    decision: "allow",
    decisionSource: "user_request",
    ruleId: null,
    ruleLabel: null,
    carriedOut: true,
    decidedEventId: null,
    errorName: null,
  });
}

export type CreateSecretResult = { status: "created"; secret: SecretMetadataRow } | { status: "limit" | "name_taken" };

/** Stores a secret under an id its seal is bound to. The user row is locked, so concurrent creates cannot pass the limit. */
export async function createSecretRecord(
  db: Db,
  input: { ciphertext: string; id: string; userId: string; name: string },
): Promise<CreateSecretResult> {
  return db.transaction(async (tx) => {
    const [user] = await tx.select({ id: users.id }).from(users).where(eq(users.id, input.userId)).for("update");
    if (!user) throw new Error(`user ${input.userId} does not exist`);
    const [count] = await tx
      .select({ total: sql<number>`count(*)::int` })
      .from(secrets)
      .where(eq(secrets.userId, input.userId));
    if (count!.total >= SECRETS_PER_USER_MAX) return { status: "limit" };
    const [secret] = await tx
      .insert(secrets)
      .values(input)
      .onConflictDoNothing({ target: [secrets.userId, secrets.name] })
      .returning(metadataColumns);
    if (!secret) return { status: "name_taken" };
    await auditSecretChange(tx, { userId: input.userId, action: "secret.create", secretId: secret.id, secretName: secret.name });
    return { status: "created", secret };
  });
}

export async function listSecretRecords(db: Db, scope: { userId: string }): Promise<SecretMetadataRow[]> {
  return db.select(metadataColumns).from(secrets).where(eq(secrets.userId, scope.userId)).orderBy(asc(secrets.name));
}

export async function getSecretRecord(db: Db, scope: { userId: string; id: string }): Promise<SecretRow | undefined> {
  const [secret] = await db
    .select()
    .from(secrets)
    .where(and(eq(secrets.id, scope.id), eq(secrets.userId, scope.userId), actorAccessCondition(scope.userId)));
  return secret;
}

/**
 * Replaces a value and counts a revision on every server sending it, in one transaction: cached
 * listings and open approvals were about the old credential. The target is the same, so "Always
 * allow" rules stay (unlike a changed reference, see updateMcpServer).
 *
 * Locks: this secret, then the servers referencing it. A server edit locks its row, then the secret
 * it moves to; a server waits here only while it already references this secret, and an edit moving
 * to this secret is one that does not yet, so the two orders never wait on each other.
 */
export async function rotateSecretRecord(
  db: Db,
  input: { ciphertext: string; id: string; userId: string },
): Promise<SecretMetadataRow | undefined> {
  const { id, userId, ciphertext } = input;
  return db.transaction(async (tx) => {
    const scope = and(eq(secrets.id, id), eq(secrets.userId, userId));
    const [current] = await tx.select({ id: secrets.id }).from(secrets).where(scope).for("update");
    if (!current) return undefined;
    const now = new Date();
    const [updated] = await tx.update(secrets).set({ ciphertext, updatedAt: now }).where(scope).returning(metadataColumns);
    await tx
      .update(mcpServers)
      .set({ revision: sql`${mcpServers.revision} + 1`, updatedAt: now })
      .where(and(eq(mcpServers.secretId, id), eq(mcpServers.userId, userId)));
    await tx.update(botIntegrations).set({ revision: sql`${botIntegrations.revision} + 1` }).where(and(eq(botIntegrations.secretId, id), eq(botIntegrations.userId, userId)));
    await auditSecretChange(tx, { userId, action: "secret.rotate", secretId: id, secretName: updated!.name });
    return updated;
  });
}

export type DeleteSecretResult = "deleted" | "in_use" | "not_found";

/** Refuses a secret a server still sends. The row lock makes a concurrent reference wait (FK: the backstop). */
export async function deleteSecretRecord(db: Db | DbTransaction, input: { userId: string; id: string }): Promise<DeleteSecretResult> {
  return db.transaction(async (tx) => {
    const scope = and(eq(secrets.id, input.id), eq(secrets.userId, input.userId));
    const [current] = await tx.select({ name: secrets.name }).from(secrets).where(scope).for("update");
    if (!current) return "not_found";
    const [reference] = await tx
      .select({ id: mcpServers.id })
      .from(mcpServers)
      .where(and(eq(mcpServers.secretId, input.id), eq(mcpServers.userId, input.userId)))
      .limit(1);
    if (reference) return "in_use";
    const [integrationReference] = await tx.select({ id: botIntegrations.id }).from(botIntegrations).where(and(eq(botIntegrations.secretId, input.id), eq(botIntegrations.userId, input.userId))).limit(1);
    if (integrationReference) return "in_use";
    const [botReference] = await tx.select({ id: bots.id }).from(bots).where(and(eq(bots.runtimeSecretId, input.id), eq(bots.userId, input.userId))).limit(1);
    if (botReference) return "in_use";
    await tx.delete(secrets).where(scope);
    await auditSecretChange(tx, { userId: input.userId, action: "secret.delete", secretId: input.id, secretName: current.name });
    return "deleted";
  });
}

/** Startup only, across users: whether a key is needed at all. Reads no value. */
export async function anySecretRecordExists(db: Db): Promise<boolean> {
  const rows = await db.select({ id: secrets.id }).from(secrets).limit(1);
  return rows.length > 0 ||
    (await db.select({ id: websiteLogins.id }).from(websiteLogins).limit(1)).length > 0 ||
    (await db.select({ id: mcpMemberCredentials.id }).from(mcpMemberCredentials).limit(1)).length > 0 ||
    (await db.select({ id: voiceSettings.id }).from(voiceSettings).where(sql`${voiceSettings.ciphertext} is not null`).limit(1)).length > 0;
}

export async function getSecretKeyCanary(db: Db): Promise<string | undefined> {
  const [row] = await db.select({ ciphertext: secretKeyCanary.ciphertext }).from(secretKeyCanary);
  return row?.ciphertext;
}

/** False when the record already exists. */
export async function insertSecretKeyCanary(db: Db, ciphertext: string): Promise<boolean> {
  const inserted = await db.insert(secretKeyCanary).values({ ciphertext }).onConflictDoNothing().returning({ id: secretKeyCanary.id });
  return inserted.length > 0;
}

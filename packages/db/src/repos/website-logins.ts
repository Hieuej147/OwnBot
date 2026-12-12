import { and, asc, count, eq, isNull } from "drizzle-orm";
import type { Db, DbTransaction } from "../client.ts";
import { bots, websiteLogins } from "../schema.ts";
import { insertAuditEvent } from "./audit.ts";

type Scope = { userId: string; botId: string };
type Login = typeof websiteLogins.$inferSelect;
const MAX_LOGINS = 100;
const metadata = {
  id: websiteLogins.id, name: websiteLogins.name, origin: websiteLogins.origin, fields: websiteLogins.fields,
  createdAt: websiteLogins.createdAt, updatedAt: websiteLogins.updatedAt,
};
const scoped = (scope: Scope) => and(eq(websiteLogins.userId, scope.userId), eq(websiteLogins.botId, scope.botId));
const owns = (scope: Scope) => and(eq(bots.userId, scope.userId), eq(bots.id, scope.botId), isNull(bots.archivedAt));

async function audit(tx: DbTransaction, scope: Scope, row: Pick<Login, "id" | "name">, change: "create" | "rotate" | "delete") {
  await insertAuditEvent(tx, {
    ...scope, initiatorKind: "person", eventType: "secret.changed", action: `website_login.${change}`,
    intent: "write", target: { secretId: row.id, secretName: row.name },
    decision: "allow", decisionSource: "user_request", carriedOut: true,
  });
}

export async function ownsWebsiteLoginBot(db: Db, scope: Scope): Promise<boolean> {
  return (await db.select({ id: bots.id }).from(bots).where(owns(scope))).length > 0;
}

export const listWebsiteLogins = (db: Db, scope: Scope) => db.select(metadata).from(websiteLogins).where(scoped(scope)).orderBy(asc(websiteLogins.name));

export async function getWebsiteLogin(db: Db, scope: Scope & { id: string }) {
  const [row] = await db.select(metadata).from(websiteLogins).where(and(scoped(scope), eq(websiteLogins.id, scope.id)));
  return row;
}

export async function findWebsiteLogin(db: Db, scope: Scope, name: string) {
  const [row] = await db.select({ ...metadata, ciphertext: websiteLogins.ciphertext }).from(websiteLogins)
    .innerJoin(bots, owns(scope))
    .where(and(scoped(scope), eq(websiteLogins.name, name)));
  return row;
}

export async function recordWebsiteLoginUse(db: Db, scope: Scope & { id: string }) {
  await db.update(websiteLogins).set({ lastUsedAt: new Date() })
    .where(and(scoped(scope), eq(websiteLogins.id, scope.id)));
}

export async function createWebsiteLogin(db: Db, row: Omit<Login, "updatedAt" | "createdAt" | "lastUsedAt">) {
  return db.transaction(async (tx) => {
    const [bot] = await tx.select({ id: bots.id }).from(bots).where(owns(row)).for("update");
    if (!bot) return { status: "not_found" } as const;
    const [total] = await tx.select({ value: count() }).from(websiteLogins).where(scoped(row));
    if (total!.value >= MAX_LOGINS) return { status: "secret_limit" } as const;
    const [login] = await tx.insert(websiteLogins).values(row)
      .onConflictDoNothing({ target: [websiteLogins.userId, websiteLogins.botId, websiteLogins.name] }).returning(metadata);
    if (!login) return { status: "secret_name_taken" } as const;
    await audit(tx, { userId: row.userId, botId: row.botId }, login, "create");
    return { status: "created", login } as const;
  });
}

export async function rotateWebsiteLogin(db: Db, scope: Scope & { id: string }, values: Pick<Login, "fields" | "ciphertext">) {
  return db.transaction(async (tx) => {
    const [bot] = await tx.select({ id: bots.id }).from(bots).where(owns(scope)).for("update");
    if (!bot) return undefined;
    const [row] = await tx.update(websiteLogins).set({ ...values, updatedAt: new Date() })
      .where(and(scoped(scope), eq(websiteLogins.id, scope.id))).returning(metadata);
    if (row) await audit(tx, { userId: scope.userId, botId: scope.botId }, row, "rotate");
    return row;
  });
}

export async function deleteWebsiteLogin(db: Db, scope: Scope & { id: string }): Promise<boolean> {
  return db.transaction(async (tx) => {
    const [bot] = await tx.select({ id: bots.id }).from(bots).where(owns(scope)).for("update");
    if (!bot) return false;
    const [row] = await tx.delete(websiteLogins).where(and(scoped(scope), eq(websiteLogins.id, scope.id))).returning(metadata);
    if (row) await audit(tx, { userId: scope.userId, botId: scope.botId }, row, "delete");
    return Boolean(row);
  });
}

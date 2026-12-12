import { and, asc, count, eq, exists, sql } from "drizzle-orm";
import { MESSAGING_MEMORY_LIMIT, type RunScope } from "@ownbot/contracts";
import type { Db, DbTransaction } from "../client.ts";
import { botIntegrations, messagingBindings, messagingMemories } from "../schema.ts";
import { checkMessagingRunSource, getMessagingRunSource } from "./messaging-authorization.ts";

type BindingScope = { userId: string; bindingId: string };
type OwnedBindingScope = BindingScope & { botId: string };

function memoryScope({ userId, bindingId }: BindingScope) {
  return and(eq(messagingMemories.userId, userId), eq(messagingMemories.bindingId, bindingId));
}

function ownedBinding(db: Db, { userId, botId, bindingId }: OwnedBindingScope) {
  return db.select({ id: messagingBindings.id }).from(messagingBindings)
    .innerJoin(botIntegrations, and(eq(botIntegrations.id, messagingBindings.integrationId), eq(botIntegrations.userId, userId)))
    .where(and(eq(messagingBindings.id, bindingId), eq(messagingBindings.userId, userId), eq(botIntegrations.botId, botId)));
}

/** The person can manage memories even after revoking the binding. */
export async function listOwnedMessagingMemories(db: Db, scope: OwnedBindingScope) {
  const binding = ownedBinding(db, scope).as("owned_binding");
  const rows = await db.select({ memory: messagingMemories }).from(binding)
    .leftJoin(messagingMemories, and(eq(messagingMemories.bindingId, binding.id), memoryScope(scope)))
    .orderBy(asc(messagingMemories.createdAt), asc(messagingMemories.id));
  return rows.length ? rows.flatMap(({ memory }) => memory ? [memory] : []) : undefined;
}

export async function deleteOwnedMessagingMemory(db: Db, scope: OwnedBindingScope & { memoryId: string }): Promise<boolean> {
  return (await db.delete(messagingMemories)
    .where(and(memoryScope(scope), eq(messagingMemories.id, scope.memoryId), exists(ownedBinding(db, scope))))
    .returning({ id: messagingMemories.id })).length > 0;
}

export function listMessagingMemories(db: Db, scope: BindingScope) {
  return db.select({ id: messagingMemories.id, text: messagingMemories.text }).from(messagingMemories)
    .where(memoryScope(scope)).orderBy(asc(messagingMemories.createdAt), asc(messagingMemories.id));
}

/** Resolve the binding from the verified run origin. Null conversation kinds predate memory. */
async function writableBinding(tx: DbTransaction, scope: RunScope) {
  const source = await getMessagingRunSource(tx, scope);
  if (!source) return { status: "unavailable" } as const;
  if (source.conversationKind === "direct") return { status: "direct" } as const;
  if (source.conversationKind !== "channel" || !await checkMessagingRunSource(tx, scope, source)) return { status: "unavailable" } as const;
  return { status: "allowed", bindingId: source.bindingId } as const;
}

export async function saveMessagingMemory(tx: DbTransaction, input: RunScope & { text: string; operationId: string }) {
  const binding = await writableBinding(tx, input);
  if (binding.status !== "allowed") return binding;
  const { userId, operationId } = input;
  const { bindingId } = binding;
  const text = input.text.trim();
  // Serialize the count and insert across turns for this binding. Inbound admission can still
  // hold a share lock on its binding while waiting for the execution thread.
  await tx.execute(sql`select pg_advisory_xact_lock(hashtextextended(${`messaging_memory:${bindingId}`}, 0))`);
  const scope = memoryScope({ userId, bindingId });
  const [prior] = await tx.select({ id: messagingMemories.id }).from(messagingMemories)
    .where(and(scope, eq(messagingMemories.operationId, operationId)));
  if (prior) return { status: "replayed", memoryId: prior.id } as const;
  const [existing] = await tx.select({ id: messagingMemories.id }).from(messagingMemories)
    .where(and(scope, eq(messagingMemories.text, text)));
  if (existing) return { status: "existing", memoryId: existing.id } as const;
  const [tally] = await tx.select({ total: count() }).from(messagingMemories).where(scope);
  if (tally!.total >= MESSAGING_MEMORY_LIMIT) return { status: "limit" } as const;
  const [memory] = await tx.insert(messagingMemories).values({ userId, bindingId, text, operationId }).returning({ id: messagingMemories.id });
  return { status: "saved", memoryId: memory!.id } as const;
}

/** The effect ledger deduplicates the call, and the immutable memory id makes deletion idempotent. */
export async function forgetMessagingMemory(tx: DbTransaction, input: RunScope & { memoryId: string }) {
  const binding = await writableBinding(tx, input);
  if (binding.status !== "allowed") return binding;
  const [deleted] = await tx.delete(messagingMemories)
    .where(and(memoryScope({ userId: input.userId, bindingId: binding.bindingId }), eq(messagingMemories.id, input.memoryId)))
    .returning({ id: messagingMemories.id });
  return { status: deleted ? "deleted" : "not_found" } as const;
}

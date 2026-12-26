import { and, eq } from "drizzle-orm";
import type { Db } from "../client.ts";
import { type BotSandboxEgressRow, botComputers, botSandboxEgress, bots } from "../schema.ts";
import { insertAuditEvent } from "./audit.ts";
import { publishBotChanges } from "./host-access.ts";
import { getMemberWebAccess, lockMemberWebAccess } from "./member-web-access.ts";
import { invalidateBotComputers } from "./bot-computers.ts";

const where = (scope: { userId: string; botId: string }) => and(eq(botSandboxEgress.userId, scope.userId), eq(botSandboxEgress.botId, scope.botId));

/** Save the mode and invalidate the old computer together, even if stopping it takes a retry. */
export async function putBotWebAccess(db: Db, input: { userId: string; botId: string; webAccess: boolean }) {
  return db.transaction(async (tx) => {
    await lockMemberWebAccess(tx, "read");
    const botScope = and(eq(bots.userId, input.userId), eq(bots.id, input.botId));
    const [bot] = await tx.select({ webAccess: bots.webAccess, memberPrivate: bots.memberPrivate, archivedAt: bots.archivedAt }).from(bots).where(botScope).for("update");
    if (!bot) return { status: "not_found" } as const;
    if (bot.archivedAt !== null) return { status: "bot_archived" } as const;

    if (input.webAccess && bot.memberPrivate && !await getMemberWebAccess(tx, input.userId)) return { status: "forbidden" } as const;

    const computerScope = and(eq(botComputers.userId, input.userId), eq(botComputers.botId, input.botId))!;
    if (bot.webAccess === input.webAccess) {
      const [pending] = await tx.select({ generation: botComputers.generation }).from(botComputers).where(and(computerScope, eq(botComputers.revocationPending, true)));
      return { status: "saved", generation: pending?.generation } as const;
    }

    await tx.update(bots).set({ webAccess: input.webAccess, updatedAt: new Date() }).where(botScope);
    await publishBotChanges(tx, [input.botId]);
    const [computer] = await invalidateBotComputers(tx, computerScope);
    await insertAuditEvent(tx, {
      userId: input.userId,
      botId: input.botId,
      threadId: null,
      runId: null,
      toolCallId: null,
      initiatorKind: "person",
      eventType: "sandbox.egress_changed",
      action: "sandbox.egress_update",
      intent: "write",
      target: { webAccess: String(input.webAccess) },
      decision: "allow",
      decisionSource: "user_request",
      ruleId: null,
      ruleLabel: null,
      carriedOut: true,
      decidedEventId: null,
      errorName: null,
    });
    return { status: "saved", generation: computer?.generation } as const;
  });
}

/** The bot's saved allowlist, or undefined when none was saved (the default: off, nothing). Scoped by user. */
export async function getBotSandboxEgress(db: Db, scope: { userId: string; botId: string }): Promise<BotSandboxEgressRow | undefined> {
  const [row] = await db.select().from(botSandboxEgress).where(where(scope)).limit(1);
  return row;
}

/** saved: the row now, whether it changed, and the row before (undefined: none was saved). */
export type PutSandboxEgressResult =
  | { status: "not_found" | "bot_archived" }
  | { status: "saved"; row: BotSandboxEgressRow; changed: boolean; previous: BotSandboxEgressRow | undefined };

/**
 * Saves the owner's allowlist (hosts already validated by contracts EgressHostSchema), in one
 * transaction holding the bot's row: not_found when the bot is not the user's, bot_archived when
 * it is archived. A change bumps the revision (the first save is revision 2: an unsaved bot is
 * revision 1) and appends a sandbox.egress_changed audit row in the same transaction; saving the
 * same values changes nothing and writes no audit.
 */
export async function putBotSandboxEgress(
  db: Db,
  input: { userId: string; botId: string; enabled: boolean; hosts: string[]; now?: Date },
): Promise<PutSandboxEgressResult> {
  const now = input.now ?? new Date();
  return db.transaction(async (tx) => {
    const [bot] = await tx
      .select({ archivedAt: bots.archivedAt })
      .from(bots)
      .where(and(eq(bots.id, input.botId), eq(bots.userId, input.userId)))
      .for("update");
    if (!bot) return { status: "not_found" } as const;
    if (bot.archivedAt !== null) return { status: "bot_archived" } as const;
    const [current] = await tx.select().from(botSandboxEgress).where(where(input)).for("update");
    if (current && current.enabled === input.enabled && JSON.stringify(current.hosts) === JSON.stringify(input.hosts)) {
      return { status: "saved", row: current, changed: false, previous: current } as const;
    }
    const revision = (current?.revision ?? 1) + 1;
    const [row] = await tx
      .insert(botSandboxEgress)
      .values({ userId: input.userId, botId: input.botId, enabled: input.enabled, hosts: input.hosts, revision, createdAt: now, updatedAt: now })
      .onConflictDoUpdate({ target: [botSandboxEgress.userId, botSandboxEgress.botId], set: { enabled: input.enabled, hosts: input.hosts, revision, updatedAt: now } })
      .returning();
    await insertAuditEvent(tx, {
      userId: input.userId,
      botId: input.botId,
      threadId: null,
      runId: null,
      toolCallId: null,
      initiatorKind: "person",
      eventType: "sandbox.egress_changed",
      action: "sandbox.egress_update",
      intent: "write",
      target: { egressRevision: String(revision), egressEnabled: String(input.enabled), egressHosts: input.hosts.join(",") },
      decision: "allow",
      decisionSource: "user_request",
      ruleId: null,
      ruleLabel: null,
      carriedOut: true,
      decidedEventId: null,
      errorName: null,
    });
    return { status: "saved", row: row!, changed: true, previous: current } as const;
  });
}

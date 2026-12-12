import { and, asc, eq, exists, isNull, or, sql } from "drizzle-orm";
import { PolicyRuleMatchSchema, type PolicyEffect, type PolicyRule, type PolicyRuleMatch } from "@ownbot/contracts";
import type { Db, DbTransaction } from "../client.ts";
import { type TeamPolicyRuleRow, bots, teamPolicyRules } from "../schema.ts";
import { botAccessCondition } from "./host-access.ts";

/** Every team rule, oldest first. */
export async function listTeamPolicyRules(db: Db | DbTransaction, userId?: string): Promise<TeamPolicyRuleRow[]> {
  return db.select().from(teamPolicyRules).where(userId ? or(isNull(teamPolicyRules.botId), exists(
    db.select({ id: bots.id }).from(bots).where(and(eq(bots.id, teamPolicyRules.botId), botAccessCondition(userId))),
  )) : undefined).orderBy(asc(teamPolicyRules.createdAt), asc(teamPolicyRules.id));
}

/** The team rules that apply to one bot: those for every bot and those for it. */
export async function loadTeamPolicyRules(db: Db | DbTransaction, botId: string): Promise<PolicyRule[]> {
  return db
    .select({ id: teamPolicyRules.id, label: teamPolicyRules.label, botId: teamPolicyRules.botId, effect: teamPolicyRules.effect, match: teamPolicyRules.match })
    .from(teamPolicyRules)
    .where(or(isNull(teamPolicyRules.botId), eq(teamPolicyRules.botId, botId)));
}

export type TeamRuleWriteResult = { status: "ok"; rule: TeamPolicyRuleRow } | { status: "bot_not_found" } | { status: "not_found" };

/** Stores a team rule; a bot that does not exist is refused (any bot of the deployment may be named). */
export async function insertTeamPolicyRule(
  db: Db,
  input: { botId: string | null; effect: PolicyEffect; match: PolicyRuleMatch; label: string; createdBy: string },
): Promise<TeamRuleWriteResult> {
  const match = PolicyRuleMatchSchema.parse(input.match);
  if (input.botId) {
    const [bot] = await db.select({ id: bots.id }).from(bots).where(eq(bots.id, input.botId)).limit(1);
    if (!bot) return { status: "bot_not_found" };
  }
  const [rule] = await db.insert(teamPolicyRules).values({ ...input, match }).returning();
  return { status: "ok", rule: rule! };
}

export async function updateTeamPolicyRule(
  db: Db,
  id: string,
  changes: { effect?: PolicyEffect; match?: PolicyRuleMatch; label?: string },
): Promise<TeamRuleWriteResult> {
  const set = {
    ...changes,
    ...(changes.match ? { match: PolicyRuleMatchSchema.parse(changes.match) } : {}),
    updatedAt: sql`now()`,
  };
  const [rule] = await db.update(teamPolicyRules).set(set).where(eq(teamPolicyRules.id, id)).returning();
  return rule ? { status: "ok", rule } : { status: "not_found" };
}

export async function deleteTeamPolicyRule(db: Db, id: string): Promise<boolean> {
  const deleted = await db.delete(teamPolicyRules).where(eq(teamPolicyRules.id, id)).returning({ id: teamPolicyRules.id });
  return deleted.length > 0;
}

import { ActorAccessRevokedError, lockActorAccess } from "./actor-access.ts";
import { and, asc, eq, exists, inArray, isNull, or, sql } from "drizzle-orm";
import {
  CONNECTORS_LOAD_TOOL,
  CONNECTORS_SEARCH_TOOL,
  TOOL_SEARCH,
  TOOL_DESCRIBE,
  PolicyRuleMatchSchema,
  PROVIDER_SESSION_TOOL,
  REMOTE_AGENT_TOOL,
  RUN_AGENT_TOOL,
  type Policy,
  type PolicyEffect,
  type PolicyRuleMatch,
  type ProviderToolQualifier,
} from "@ownbot/contracts";
import type { Db, DbTransaction } from "../client.ts";
import { type PolicyRuleRow, bots, policyRules, users } from "../schema.ts";
import { loadBoundaryRules } from "./boundaries.ts";
import { getApprovalPreferences, getGovernanceSettings } from "./governance-settings.ts";
import { loadTeamPolicyRules } from "./team-policy-rules.ts";
import { botAccessCondition } from "./host-access.ts";

export interface PolicyRuleInput {
  userId: string;
  /** null or absent → the rule applies to every bot of the user. */
  botId?: string | null;
  effect: PolicyEffect;
  match: PolicyRuleMatch;
  label?: string;
}

/**
 * Stores a rule. The match is validated first (strict schema), so a malformed rule is refused
 * here instead of being stored and treated as broken at evaluation time. A bot of another user
 * is refused by the (bot_id, user_id) foreign key.
 */
export async function insertPolicyRule(db: Db, input: PolicyRuleInput): Promise<PolicyRuleRow> {
  const match = PolicyRuleMatchSchema.parse(input.match);
  return db.transaction(async (tx) => {
    if (!await lockActorAccess(tx, input.userId)) throw new ActorAccessRevokedError();
    const [row] = await tx.insert(policyRules).values({
      userId: input.userId, botId: input.botId ?? null, effect: input.effect, match, label: input.label ?? "",
    }).returning();
    return row!;
  });
}

/**
 * Everything that decides one bot's actions: the deployment's Boundaries and settings, the team
 * rules for this bot and every bot, and the user's own rules for this bot and all their bots (never
 * another user's or another bot's) and preferences. Read in one snapshot, so an action is never
 * decided by half of an administrator's change.
 */
export async function loadPolicy(db: Db, scope: { userId: string; botId: string }): Promise<Policy> {
  return db.transaction(async (tx) => {
    const [settings, boundaryRules, teamRules, preferences, personalRules] = [
      await getGovernanceSettings(tx),
      await loadBoundaryRules(tx),
      await loadTeamPolicyRules(tx, scope.botId),
      await getApprovalPreferences(tx, scope.userId),
      await tx
        .select({ id: policyRules.id, label: policyRules.label, botId: policyRules.botId, effect: policyRules.effect, match: policyRules.match })
        .from(policyRules)
        .where(and(eq(policyRules.userId, scope.userId), or(isNull(policyRules.botId), eq(policyRules.botId, scope.botId)))),
    ];
    return {
      boundaries: { mode: settings.boundaryMode, rules: boundaryRules },
      teamRules,
      personalRules,
      team: settings.team,
      preferences,
    };
  }, { isolationLevel: "repeatable read", accessMode: "read only" });
}

function visiblePersonalRules(db: Db | DbTransaction, userId: string) {
  return and(eq(policyRules.userId, userId), or(isNull(policyRules.botId), exists(
    db.select({ id: bots.id }).from(bots).where(and(eq(bots.id, policyRules.botId), botAccessCondition(userId))),
  )));
}

/** A user's own global rules and rules for visible bots, oldest first. */
export async function listPersonalPolicyRules(db: Db, scope: { userId: string }): Promise<PolicyRuleRow[]> {
  return db.select().from(policyRules).where(visiblePersonalRules(db, scope.userId)).orderBy(asc(policyRules.createdAt), asc(policyRules.id));
}

/** Changes one of the user's own rules; undefined when they have no such rule. */
export async function updatePersonalPolicyRule(
  db: Db,
  input: { userId: string; ruleId: string; effect?: PolicyEffect; match?: PolicyRuleMatch; label?: string },
): Promise<PolicyRuleRow | undefined> {
  const { userId, ruleId, ...changes } = input;
  const set = { ...changes, ...(changes.match ? { match: PolicyRuleMatchSchema.parse(changes.match) } : {}), updatedAt: sql`now()` };
  return db.transaction(async (tx) => {
    if (!await lockActorAccess(tx, userId)) return undefined;
    const [rule] = await tx.update(policyRules).set(set).where(and(eq(policyRules.id, ruleId), visiblePersonalRules(tx, userId))).returning();
    return rule;
  });
}

/** Removes one of the user's own rules; false when they have no such rule. */
export async function deletePersonalPolicyRule(db: Db, input: { userId: string; ruleId: string }): Promise<boolean> {
  const deleted = await db.delete(policyRules).where(and(eq(policyRules.id, input.ruleId), visiblePersonalRules(db, input.userId))).returning({ id: policyRules.id });
  return deleted.length > 0;
}

/** The allow rules of one bot of one user (the rules "Always allow" manages), oldest first. */
export async function listBotAllowRules(db: Db, scope: { userId: string; botId: string }): Promise<PolicyRuleRow[]> {
  return db
    .select()
    .from(policyRules)
    .where(
      and(eq(policyRules.userId, scope.userId), eq(policyRules.botId, scope.botId), eq(policyRules.effect, "allow")),
    )
    .orderBy(asc(policyRules.createdAt), asc(policyRules.id));
}

/** Global rules are visible for the owner's bots, but this read surface grants no mutation. */
export async function listGlobalPolicyRules(db: Db, scope: { userId: string }): Promise<PolicyRuleRow[]> {
  return db.select().from(policyRules)
    .where(and(eq(policyRules.userId, scope.userId), isNull(policyRules.botId)))
    .orderBy(asc(policyRules.createdAt), asc(policyRules.id));
}

export type AllowToolResult =
  | { status: "created"; rule: PolicyRuleRow }
  | { status: "existing"; rule: PolicyRuleRow }
  | { status: "bot_not_found" }
  | { status: "bot_archived" };

/**
 * "Always allow": an allow rule for one exact tool match on one of the user's bots.
 * Lock the bot row so concurrent saves of the same match return one rule.
 * The caller checks that the tool exists.
 */
export async function allowToolForBot(
  db: Db,
  input: {
    userId: string; botId: string; tool: string; label: string; host?: string;
    apiKey?: { name: string; origin: string }; providerTool?: ProviderToolQualifier;
  },
): Promise<AllowToolResult> {
  if (input.tool === RUN_AGENT_TOOL && !input.providerTool) throw new Error("Provider tool rules require a qualifier.");
  const match = PolicyRuleMatchSchema.parse({
    tools: [input.tool], hosts: input.host ? [input.host] : undefined, apiKey: input.apiKey, providerTool: input.providerTool,
  });
  return db.transaction(async (tx) => {
    const [bot] = await tx
      .select({ archivedAt: bots.archivedAt })
      .from(bots)
      .where(and(eq(bots.id, input.botId), eq(bots.userId, input.userId)))
      .for("update");
    if (!bot) return { status: "bot_not_found" };
    if (bot.archivedAt) return { status: "bot_archived" };
    const [existing] = await tx
      .select()
      .from(policyRules)
      .where(
        and(
          eq(policyRules.userId, input.userId),
          eq(policyRules.botId, input.botId),
          eq(policyRules.effect, "allow"),
          sql`${policyRules.match} = ${JSON.stringify(match)}::jsonb`,
        ),
      )
      .orderBy(asc(policyRules.createdAt), asc(policyRules.id))
      .limit(1);
    if (existing) return { status: "existing", rule: existing };
    const [rule] = await tx
      .insert(policyRules)
      .values({ userId: input.userId, botId: input.botId, effect: "allow", match, label: input.label })
      .returning();
    return { status: "created", rule: rule! };
  });
}

/** Removes one allow rule of one bot of the user; false when there is no such rule. */
export async function deleteBotAllowRule(
  db: Db,
  input: { userId: string; botId: string; ruleId: string },
): Promise<boolean> {
  const deleted = await db
    .delete(policyRules)
    .where(
      and(
        eq(policyRules.id, input.ruleId),
        eq(policyRules.userId, input.userId),
        eq(policyRules.botId, input.botId),
        eq(policyRules.effect, "allow"),
      ),
    )
    .returning({ id: policyRules.id });
  return deleted.length > 0;
}

/**
 * The rules every user starts with, for all their bots: only allows of tools that look and never
 * change anything, so a deployment with the "rules" default stays usable. Under "always_allow"
 * (OpenBot "Everything else") they change nothing. The ask rules users were once given are gone
 * (migration 0092): asking is the person's choice (Approvals), and commands on the bot's computer
 * ask through approval_preferences.sandbox_commands. Exact tool names, so a tool added later is not
 * covered. Migrations 0015, 0026, 0032, 0064, 0075 and 0082 inserted the same rules for users that
 * existed before.
 */
export const DEFAULT_POLICY_RULES = [
  { effect: "allow", match: { tools: ["get_current_time"] }, label: "default: read the time" },
  // It pages through a result this run already received: it reads nothing new.
  { effect: "allow", match: { tools: ["read_tool_result"] }, label: "default: read shortened tool results" },
  { effect: "allow", match: { tools: ["list_agents"] }, label: "default: list local teammates" },
  { effect: "allow", match: { tools: [REMOTE_AGENT_TOOL] }, label: "default: dial remote agents" },
  { effect: "allow", match: { tools: [PROVIDER_SESSION_TOOL] }, label: "default: start provider sessions" },
  { effect: "allow", match: { tools: ["schedule_list"] }, label: "default: list schedules" },
  // They read the list already discovered: nothing leaves, and a tool they find is still decided by its own name.
  { effect: "allow", match: { tools: [CONNECTORS_SEARCH_TOOL, CONNECTORS_LOAD_TOOL] }, label: "default: browse connector tools" },
  { effect: "allow", match: { tools: [TOOL_SEARCH, TOOL_DESCRIBE] }, label: "default: browse tools" },
  { effect: "allow", match: { tools: ["list_files", "read_file"] }, label: "default: list and read sandbox files" },
] as const satisfies ReadonlyArray<{ effect: PolicyEffect; match: PolicyRuleMatch; label: string }>;

/**
 * Gives a new user the default rules; a rule whose label the user already has (for all bots) is
 * not added again, so it is safe to repeat and to run concurrently (the user row is locked). Call
 * it where a user is created, not on every request: a default rule the user removed must stay
 * removed.
 */
export async function ensureDefaultPolicy(db: Db, input: { userId: string }): Promise<void> {
  await db.transaction(async (tx) => {
    const [user] = await tx.select({ id: users.id }).from(users).where(eq(users.id, input.userId)).for("update");
    if (!user) throw new Error(`user ${input.userId} does not exist`);
    const labels = DEFAULT_POLICY_RULES.map((rule) => rule.label);
    const present = await tx
      .select({ label: policyRules.label })
      .from(policyRules)
      .where(
        and(eq(policyRules.userId, input.userId), isNull(policyRules.botId), inArray(policyRules.label, labels)),
      );
    const have = new Set(present.map((row) => row.label));
    const missing = DEFAULT_POLICY_RULES.filter((rule) => !have.has(rule.label));
    if (missing.length === 0) return;
    await tx.insert(policyRules).values(
      missing.map((rule) => ({
        userId: input.userId,
        botId: null,
        effect: rule.effect,
        match: PolicyRuleMatchSchema.parse(rule.match),
        label: rule.label,
      })),
    );
  });
}

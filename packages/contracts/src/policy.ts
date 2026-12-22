import { z } from "zod";
import type { ApprovalPreferences, ReviewVerdict, TeamApprovalSettings } from "./approvals.ts";
import type { BoundaryPolicy } from "./boundaries.ts";
import { ComposioToolkitSlugSchema } from "./composio.ts";
import { McpServerSlugSchema } from "./mcp.ts";
import { ApiKeyNameSchema, ApiKeyOriginSchema } from "./api-keys.ts";
import { ProviderIdSchema, type ProviderId } from "./providers.ts";

/**
 * What an approval rule does when it matches (OpenBot "behaviours", plus OwnBot's "deny"), from the
 * most permissive to the strictest. Of all rules that match, the strictest wins; between a team rule
 * and a personal rule of the same strictness, the team rule wins. Rule order never matters.
 * - allow: the bot acts without asking;
 * - pre_approved: the bot acts only when the person asked for this exact action in this run (the
 *   reviewer decides), otherwise it asks;
 * - ask: the bot asks first;
 * - hand_off: the person does it themselves ("I did it myself");
 * - deny: the bot never does it (shown as "Never").
 */
export const POLICY_EFFECTS = ["allow", "pre_approved", "ask", "hand_off", "deny"] as const;
export type PolicyEffect = (typeof POLICY_EFFECTS)[number];

/** Strictness of an effect: a higher rank wins. */
export function policyEffectRank(effect: PolicyEffect): number {
  return POLICY_EFFECTS.indexOf(effect);
}

/**
 * Deployment-wide default for what nothing else decides; never accepted from a client or a model.
 * always_allow: the bot acts (OpenBot "Everything else"); rules: it is refused (fail-closed
 * deployments and tests).
 */
export type ToolPolicyMode = "always_allow" | "rules";

/**
 * Who set the action in motion, assigned by the server from the way in (never read from a
 * request body): a person in a chat, a routine, or another bot.
 */
export const INITIATOR_KINDS = ["person", "routine", "bot"] as const;
export type InitiatorKind = (typeof INITIATOR_KINDS)[number];

/**
 * A closed set keeps mistyped policy intents from silently failing to match. "fetch" covers
 * network calls such as dialling a bot's remote agent endpoint.
 */
export const ACTION_INTENTS = ["read", "write", "fetch", "execute"] as const;
export type ActionIntent = (typeof ACTION_INTENTS)[number];

/**
 * The reserved action name of dialling a bot's remote AG-UI endpoint:
 * governed like a tool, with intent "fetch", but never offered to a model.
 */
export const REMOTE_AGENT_TOOL = "remote_agent";

/**
 * The reserved action name of starting a CLI bot's provider session in its sandbox:
 * governed like remote_agent (intent "fetch", target host = the provider id), never offered to a model.
 */
export const PROVIDER_SESSION_TOOL = "provider_session";
/** A provider permission whose arguments have no canonical OwnBot tool shape. */
export const RUN_AGENT_TOOL = "run_agent_tool";

export const ProviderToolQualifierSchema = z.object({
  provider: ProviderIdSchema,
  providerTool: z.string().regex(/^(?!.*:\/\/)[\w.:/-]{1,200}$/)
    .refine((name) => name === name.trim() && name !== RUN_AGENT_TOOL),
});
export type ProviderToolQualifier = z.infer<typeof ProviderToolQualifierSchema>;

export const TOOL_NAME_MAX_LENGTH = 128;
export const MATCH_LIST_MAX_LENGTH = 100;

const ToolNameSchema = z.string().min(1).max(TOOL_NAME_MAX_LENGTH);

/**
 * A host as PolicyContext.host carries it: lower case, already in ASCII. Anything else could never
 * match, so a deny written that way is invalid (invalid rules fail closed) rather than silent.
 */
const HostSchema = z.string().min(1).max(TOOL_NAME_MAX_LENGTH * 2).regex(/^[a-z0-9._:[\]-]+$/);

/** A non-empty list: an empty one would match nothing, which a rule never means to say. */
function matchList<T extends z.ZodTypeAny>(item: T) {
  return z.array(item).min(1).max(MATCH_LIST_MAX_LENGTH).optional();
}

/**
 * When an approval rule applies (OpenBot matches bot, tool, effect and target by glob; OwnBot keeps
 * exact lists, checked strictly). Every field present must match (AND); within a field, one element
 * must match (OR); `{}` matches every action. Strict: an unknown field makes the rule invalid rather
 * than broader or narrower.
 */
export const PolicyRuleMatchSchema = z
  .object({
    tools: matchList(ToolNameSchema),
    intents: matchList(z.enum(ACTION_INTENTS)),
    initiators: matchList(z.enum(INITIATOR_KINDS)),
    /** Never matches an action with no host. */
    hosts: matchList(HostSchema),
    /** MCP server slugs. Never matches an action with no server. */
    servers: matchList(McpServerSlugSchema),
    /** Composio toolkit slugs, apart from servers: an MCP server may have the slug of a toolkit. */
    composioToolkits: matchList(ComposioToolkitSlugSchema),
    apiKey: z.object({ name: ApiKeyNameSchema, origin: ApiKeyOriginSchema }).strict().optional(),
    providerTool: ProviderToolQualifierSchema.strict().optional(),
  })
  .strict()
  .refine(({ tools, providerTool }) => !providerTool || (tools?.length === 1 && tools[0] === RUN_AGENT_TOOL),
    { path: ["providerTool"], message: "A provider tool qualifier requires exactly the run_agent_tool action" });

export type PolicyRuleMatch = z.infer<typeof PolicyRuleMatchSchema>;

/**
 * An approval rule as stored (a person's own, or a team rule an administrator set). `effect` and
 * `match` are checked when the policy is evaluated, not trusted.
 */
export interface PolicyRule {
  id: string;
  label: string;
  /** null: a rule for every bot; otherwise the bot it is about. */
  botId: string | null;
  effect: string;
  match: unknown;
}

/**
 * Everything that decides one bot's actions, loaded by the server for each action: the deployment's
 * Boundaries, the team rules and team settings an administrator set, and the person's own rules and
 * preferences. Only the rules of the acting bot and of every bot are present.
 */
export interface Policy {
  boundaries: BoundaryPolicy;
  teamRules: readonly PolicyRule[];
  personalRules: readonly PolicyRule[];
  team: TeamApprovalSettings;
  preferences: ApprovalPreferences;
}

/** What a rule can match on, built by the server from the action it is about to run. */
export interface PolicyContext {
  tool: string;
  intent: ActionIntent;
  initiator: InitiatorKind;
  /** The acting bot, and the person whose bot it is. */
  botId: string;
  userId: string;
  /** The action's audit target host, when it has one. */
  host?: string;
  /** The action's audit target MCP server slug, when it has one. */
  server?: string;
  /** The action's audit target Composio toolkit, when it has one. */
  composioToolkit?: string;
  apiKey?: { name: string; origin: string };
  /** A sandbox file tool's workspace-relative path. */
  path?: string;
  /** Shell command or structured execute input. Never recorded in the audit trail. */
  command?: string;
  /** Server-set for a native tool that the provider will execute. */
  nativeProviderTool?: true | "internal";
  provider?: ProviderId;
  providerTool?: string;
}

/** The outcome of a policy evaluation: only "allow" lets an action run. */
export const POLICY_DECISIONS = ["allow", "deny", "ask", "hand_off"] as const;
export type PolicyDecisionKind = (typeof POLICY_DECISIONS)[number];

/**
 * Which layer decided, in the order they are consulted: a Boundaries rule (always a deny), a
 * built-in safety requirement (hand_off), the person's setting for commands on the bot's computer,
 * a team rule, a personal rule, the reviewer, the person's "Ask before making changes", and the
 * deployment default (ToolPolicyMode).
 */
export const POLICY_DECISION_SOURCES = [
  "boundary",
  "safety",
  "sandbox_commands",
  "team_rule",
  "rule",
  "auto_review",
  "ask_before_changes",
  "default",
] as const;
export type PolicyDecisionSource = (typeof POLICY_DECISION_SOURCES)[number];

/** A rule an evaluation names: its id and label as stored. */
export interface DecidingRule {
  id: string;
  label: string;
}

export interface PolicyDecision {
  decision: PolicyDecisionKind;
  source: PolicyDecisionSource;
  /** The deciding rule (Boundaries, team or personal), null when no rule decided. */
  rule: DecidingRule | null;
  /** Why, in words that go in front of a person (and the bot, for a refusal). */
  reason: string;
  /** A Boundaries rule that matched in Trial mode: recorded, and the action went on. */
  trial: DecidingRule | null;
  /** The reviewer's verdict, when it was asked. */
  review: ReviewVerdict | null;
  /** Rules whose effect, match or expression failed validation, sorted; reported, never trusted. */
  invalidRuleIds: string[];
}

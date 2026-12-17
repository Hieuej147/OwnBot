import { z } from "zod";
import { AnswerQuestionBodySchema, InterruptQuestionsSchema } from "./interrupts.ts";
import { ConfirmBlockSchema } from "./confirm-card.ts";
import { POLICY_EFFECTS, PolicyRuleMatchSchema, ProviderToolQualifierSchema, RUN_AGENT_TOOL, TOOL_NAME_MAX_LENGTH, type Policy } from "./policy.ts";
import { SkillApprovalPreviewSchema } from "./skills.ts";

/**
 * Approvals (OpenBot): when a bot asks first, hands an action to the person, or acts on its own.
 * Built-in safety requirements and the reviewer are decided in @ownbot/core; this file holds the
 * settings, the reviewer's verdict and the HTTP shapes.
 */

/** "Commands on the bot's computer": what a command in the bot's sandbox does without a rule. */
export const SANDBOX_COMMAND_POLICIES = ["allow", "ask", "never"] as const;
export type SandboxCommandPolicy = (typeof SANDBOX_COMMAND_POLICIES)[number];

/** Tools that start, interact with or stop a program on the bot's computer. */
export const SANDBOX_COMMAND_TOOLS: readonly string[] = ["run_command", "cancel_command_job", "browser_navigate", "browser_act", "computer_act"];

/** A member's setting under the team's cap: the stricter of the two applies. */
export function effectiveSandboxCommands(member: SandboxCommandPolicy, cap: SandboxCommandPolicy): SandboxCommandPolicy {
  return SANDBOX_COMMAND_POLICIES.indexOf(member) >= SANDBOX_COMMAND_POLICIES.indexOf(cap) ? member : cap;
}

/** A person's own "Before a bot acts" settings (OpenBot defaults: off, off, ask). */
export const ApprovalPreferencesSchema = z.object({
  /** Ask before any action that is not a read, unless a rule allows it. */
  askBeforeChanges: z.boolean(),
  /** A reviewer model checks actions that are not reads before they run. */
  autoReview: z.boolean(),
  sandboxCommands: z.enum(SANDBOX_COMMAND_POLICIES),
});
export type ApprovalPreferences = z.infer<typeof ApprovalPreferencesSchema>;
export const DEFAULT_APPROVAL_PREFERENCES: ApprovalPreferences = Object.freeze({ askBeforeChanges: false, autoReview: false, sandboxCommands: "ask" });
export const ApprovalPreferencesResponseSchema = z.object({ preferences: ApprovalPreferencesSchema });
export const UpdateApprovalPreferencesBodySchema = ApprovalPreferencesSchema.partial().strict()
  .refine((body) => Object.keys(body).length > 0, { message: "nothing to change" });

/** What an administrator sets for everyone. */
export const TeamApprovalSettingsSchema = z.object({
  /** Members may set personal rules; when off, only team rules apply. */
  memberRules: z.boolean(),
  /** Auto-review is on for everyone, whatever their own setting. */
  requireAutoReview: z.boolean(),
  /** The most a member's "Commands on the bot's computer" may allow. */
  sandboxCommandsCap: z.enum(SANDBOX_COMMAND_POLICIES),
});
export type TeamApprovalSettings = z.infer<typeof TeamApprovalSettingsSchema>;
export const DEFAULT_TEAM_APPROVAL_SETTINGS: TeamApprovalSettings = Object.freeze({ memberRules: true, requireAutoReview: false, sandboxCommandsCap: "allow" });
export const TeamApprovalSettingsResponseSchema = z.object({ team: TeamApprovalSettingsSchema });
export const UpdateTeamApprovalSettingsBodySchema = TeamApprovalSettingsSchema.partial().strict()
  .refine((body) => Object.keys(body).length > 0, { message: "nothing to change" });

/** The safety requirements the reviewer can name, beyond the built-in keyword check. */
export const SAFETY_CATEGORIES = ["none", "credentials", "security_settings", "payments"] as const;
export type SafetyCategory = (typeof SAFETY_CATEGORIES)[number];

export const REVIEW_VERDICTS = ["proceed", "needs_approval", "hand_off"] as const;

/** The reviewer model's answer, as it must be written; anything else fails closed. */
export const ReviewAnswerSchema = z.object({
  verdict: z.enum(REVIEW_VERDICTS),
  preApproved: z.boolean(),
  reason: z.string().min(1).max(1_000),
  safety: z.enum(SAFETY_CATEGORIES).default("none"),
});
export type ReviewAnswer = z.infer<typeof ReviewAnswerSchema>;

/** A verdict as the policy uses it; failedClosed when the reviewer could not give one. */
export interface ReviewVerdict extends ReviewAnswer {
  failedClosed: boolean;
}

/** How long the reviewer may take before the action needs approval. */
export const REVIEW_TIMEOUT_MS = 15_000;

const RuleLabelSchema = z.string().trim().max(200);

/** A rule as the Approvals pages show it (personal or team). */
export const ApprovalRuleRowSchema = z.object({
  id: z.string().uuid(),
  label: z.string(),
  botId: z.string().uuid().nullable(),
  effect: z.enum(POLICY_EFFECTS),
  match: PolicyRuleMatchSchema,
  createdAt: z.string().datetime(),
});
export type ApprovalRuleRow = z.infer<typeof ApprovalRuleRowSchema>;

export const CreateApprovalRuleBodySchema = z.object({
  // Absent: no label, and every bot.
  label: RuleLabelSchema.optional(),
  botId: z.string().uuid().nullable().optional(),
  effect: z.enum(POLICY_EFFECTS),
  match: PolicyRuleMatchSchema,
}).strict();
export type CreateApprovalRuleBody = z.infer<typeof CreateApprovalRuleBodySchema>;
export const UpdateApprovalRuleBodySchema = z.object({
  label: RuleLabelSchema.optional(),
  effect: z.enum(POLICY_EFFECTS).optional(),
  match: PolicyRuleMatchSchema.optional(),
}).strict().refine((body) => Object.keys(body).length > 0, { message: "nothing to change" });
export type UpdateApprovalRuleBody = z.infer<typeof UpdateApprovalRuleBodySchema>;
export const ApprovalRuleResponseSchema = z.object({ rule: ApprovalRuleRowSchema });

/** Settings → Approvals: the person's settings, their rules, and the team's (read-only for them). */
export const ApprovalsResponseSchema = z.object({
  preferences: ApprovalPreferencesSchema,
  team: TeamApprovalSettingsSchema,
  rules: z.array(ApprovalRuleRowSchema),
  teamRules: z.array(ApprovalRuleRowSchema),
});
export type ApprovalsResponse = z.infer<typeof ApprovalsResponseSchema>;

/** Admin → Approvals. */
export const TeamApprovalsResponseSchema = z.object({
  team: TeamApprovalSettingsSchema,
  teamRules: z.array(ApprovalRuleRowSchema),
});
export type TeamApprovalsResponse = z.infer<typeof TeamApprovalsResponseSchema>;

/** "Waiting for you": a pending approval, hand-off or question of one of the person's bots. */
export const ApprovalInboxItemSchema = z.object({
  ...ProviderToolQualifierSchema.partial().shape,
  interruptId: z.string().uuid(),
  kind: z.enum(["approval_required", "hand_off", "question"]),
  question: InterruptQuestionsSchema.optional(),
  confirmBlock: ConfirmBlockSchema.optional(),
  botId: z.string().uuid(),
  threadId: z.string().uuid(),
  toolName: z.string(),
  /** Why the bot waits, in words (the hand-off's reason, or the question asked). */
  message: z.string(),
  /** Other interrupts of the same chat: they are answered together, in the chat. */
  answerInChat: z.boolean(),
  live: z.literal(true).optional(),
  arguments: z.string().optional(),
  skillPreview: SkillApprovalPreviewSchema.optional(),
  createdAt: z.string().datetime(),
  expiresAt: z.string().datetime(),
});
export type ApprovalInboxItem = z.infer<typeof ApprovalInboxItemSchema>;
export const ApprovalInboxSchema = z.object({ items: z.array(ApprovalInboxItemSchema) });

/** Live CLI hand-offs have a separate answer from approvals and resume-based hand-offs. */
export const AnswerApprovalBodySchema = z.union([
  z.object({ approved: z.boolean() }).strict(),
  z.object({ doneByPerson: z.boolean() }).strict(),
  AnswerQuestionBodySchema,
]);
export type AnswerApprovalBody = z.infer<typeof AnswerApprovalBodySchema>;
export const ApprovalInboxAnswerResponseSchema = z.object({ threadId: z.string().uuid(), runId: z.string().uuid() }).strict();

// "Always allow" on a tool card and the bot's Permissions section.
/** A provider tool rule must be verified against a pending approval for that exact tool. */
export const AllowToolBodySchema = z.object({
  tool: z.string().min(1).max(TOOL_NAME_MAX_LENGTH),
  interruptId: z.string().uuid().optional(),
  providerTool: ProviderToolQualifierSchema.strict().optional(),
}).strict().refine(({ tool, providerTool, interruptId }) => tool === RUN_AGENT_TOOL ? !!providerTool && !!interruptId : !providerTool,
  { path: ["providerTool"], message: "Only run_agent_tool requires a provider tool qualifier and an interrupt" });
export const PolicyRuleIdSchema = z.string().uuid();
export const AllowRuleSchema = z.object({ id: z.string(), label: z.string(), match: z.unknown(), createdAt: z.string() });
export const AllowRuleResponseSchema = z.object({ rule: AllowRuleSchema });
export const GlobalPolicyRuleSchema = AllowRuleSchema.extend({ botId: z.null(), effect: z.enum(POLICY_EFFECTS) });
export const AllowRulesResponseSchema = z.object({ rules: z.array(AllowRuleSchema), globalRules: z.array(GlobalPolicyRuleSchema) });
export type AllowRulesResponse = z.infer<typeof AllowRulesResponseSchema>;
export type AllowToolBody = z.infer<typeof AllowToolBodySchema>;
export type AllowRule = z.infer<typeof AllowRuleSchema>;

/**
 * A policy with nothing configured but `parts`: enforced Boundaries without rules, no team rules, the
 * default team settings and the person's default preferences.
 */
export function defaultPolicy(parts: Partial<Policy> = {}): Policy {
  return {
    boundaries: { mode: "enforce", rules: [] },
    teamRules: [],
    personalRules: [],
    team: { ...DEFAULT_TEAM_APPROVAL_SETTINGS },
    preferences: { ...DEFAULT_APPROVAL_PREFERENCES },
    ...parts,
  };
}

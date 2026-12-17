import {
  ApprovalInboxSchema,
  ApprovalRuleRowSchema,
  ApprovalsResponseSchema,
  ASK_UI_TOOL,
  ASK_USER_TOOL,
  ProviderToolQualifierSchema,
  RUN_AGENT_TOOL,
  SECRET_REQUEST_TOOL,
  TeamApprovalsResponseSchema,
  stepLabel,
  storedCallTarget,
  type ApprovalPreferences,
  type ApprovalRuleRow,
  type ApprovalsResponse,
  type CreateApprovalRuleBody,
  type TeamApprovalSettings,
  type TeamApprovalsResponse,
  type UpdateApprovalRuleBody,
} from "@ownbot/contracts";
import {
  type Db,
  deletePersonalPolicyRule,
  deleteTeamPolicyRule,
  getApprovalPreferences,
  getAccessibleBot,
  getGovernanceSettings,
  insertPolicyRule,
  insertTeamPolicyRule,
  listApprovalInbox,
  listPersonalPolicyRules,
  listTeamPolicyRules,
  updateApprovalPreferences,
  updateGovernanceSettings,
  updatePersonalPolicyRule,
  updateTeamPolicyRule,
} from "@ownbot/db";
import { readMessageContent } from "@ownbot/core";

export class ApprovalError extends Error {
  constructor(readonly code: "not_found" | "member_rules_off" | "answer_in_chat") {
    super(code);
    this.name = "ApprovalError";
  }
}

type StoredRule = { id: string; label: string; botId: string | null; effect: string; match: unknown; createdAt: Date };

/** A stored rule for the page; one that no longer validates (an older shape) is left out, never shown as something else. */
function rows(rules: readonly StoredRule[]): ApprovalRuleRow[] {
  return rules.flatMap((rule) => {
    const parsed = ApprovalRuleRowSchema.safeParse({ ...rule, createdAt: rule.createdAt.toISOString() });
    return parsed.success ? [parsed.data] : [];
  });
}

/**
 * Approvals (OpenBot): a person's "Before a bot acts" settings and rules, the team's settings and
 * rules an administrator sets, and the approvals waiting for the person.
 */
export function createApprovalService(db: Db) {
  async function requireOwnBot(userId: string, botId: string | null): Promise<void> {
    if (!botId) return;
    const bot = await getAccessibleBot(db, { botId, userId });
    if (!bot || bot.userId !== userId) throw new ApprovalError("not_found");
  }
  async function requireMemberRules(): Promise<void> {
    if (!(await getGovernanceSettings(db)).team.memberRules) throw new ApprovalError("member_rules_off");
  }
  return {
    async get(userId: string): Promise<ApprovalsResponse> {
      const [settings, preferences, rules, teamRules] = [
        await getGovernanceSettings(db),
        await getApprovalPreferences(db, userId),
        await listPersonalPolicyRules(db, { userId }),
        await listTeamPolicyRules(db, userId),
      ];
      return ApprovalsResponseSchema.parse({ preferences, team: settings.team, rules: rows(rules), teamRules: rows(teamRules) });
    },
    async setPreferences(userId: string, changes: Partial<ApprovalPreferences>): Promise<ApprovalPreferences> {
      return updateApprovalPreferences(db, userId, changes);
    },
    async addRule(userId: string, body: CreateApprovalRuleBody): Promise<ApprovalRuleRow> {
      await requireOwnBot(userId, body.botId ?? null);
      await requireMemberRules();
      const rule = await insertPolicyRule(db, { userId, botId: body.botId ?? null, effect: body.effect, match: body.match, label: body.label ?? "" });
      return rows([rule])[0]!;
    },
    async updateRule(userId: string, ruleId: string, body: UpdateApprovalRuleBody): Promise<ApprovalRuleRow> {
      await requireMemberRules();
      const rule = await updatePersonalPolicyRule(db, { userId, ruleId, ...body });
      if (!rule) throw new ApprovalError("not_found");
      return rows([rule])[0]!;
    },
    async removeRule(userId: string, ruleId: string): Promise<void> {
      if (!(await deletePersonalPolicyRule(db, { userId, ruleId }))) throw new ApprovalError("not_found");
    },

    /** "Waiting for you": the person's pending approvals, hand-offs and questions. */
    async inbox(userId: string) {
      const items = await listApprovalInbox(db, { userId });
      return ApprovalInboxSchema.parse({
        items: items.map(({ interrupt, tool, threadPending, live, content, target }) => {
          const question = interrupt.kind === "question" ? interrupt.question : null;
          const confirmBlock = interrupt.kind === "question" ? interrupt.confirmBlock : null;
          const toolName = interrupt.originalToolName ?? (question ? ASK_USER_TOOL : confirmBlock ? ASK_UI_TOOL : tool);
          const call = readMessageContent(content).toolCalls?.find(({ id }) => id === interrupt.toolCallId)?.function;
          const args = call && storedCallTarget(call).arguments;
          const qualifier = toolName === RUN_AGENT_TOOL ? ProviderToolQualifierSchema.safeParse(target).data : undefined;
          const label = toolName === RUN_AGENT_TOOL ? qualifier ? stepLabel(toolName, qualifier) : "a provider tool" : toolName;
          return {
            interruptId: interrupt.id,
            kind: interrupt.kind,
            botId: interrupt.botId,
            threadId: interrupt.threadId,
            toolName,
            ...qualifier,
            message: question?.[0]?.question ?? confirmBlock?.title ?? interrupt.handOffReason ?? `Allow the assistant to run ${label}?`,
            ...(question ? { question } : {}),
            ...(confirmBlock ? { confirmBlock } : {}),
            answerInChat: !live && threadPending > 1,
            ...(live ? { live: true } : {}),
            ...(!question && !confirmBlock && !interrupt.skillPreview && (live || toolName === SECRET_REQUEST_TOOL || toolName === "fetch_url" || toolName === "run_command") ? { arguments: args } : {}),
            ...(interrupt.skillPreview ? { skillPreview: interrupt.skillPreview } : {}),
            createdAt: interrupt.createdAt.toISOString(),
            expiresAt: interrupt.expiresAt.toISOString(),
          };
        }),
      });
    },

    // Administrators (the route checks the role).
    async team(): Promise<TeamApprovalsResponse> {
      const [settings, teamRules] = [await getGovernanceSettings(db), await listTeamPolicyRules(db)];
      return TeamApprovalsResponseSchema.parse({ team: settings.team, teamRules: rows(teamRules) });
    },
    async setTeam(adminId: string, changes: Partial<TeamApprovalSettings>): Promise<TeamApprovalSettings> {
      return (await updateGovernanceSettings(db, { team: changes, updatedBy: adminId })).team;
    },
    async addTeamRule(adminId: string, body: CreateApprovalRuleBody): Promise<ApprovalRuleRow> {
      const result = await insertTeamPolicyRule(db, { botId: body.botId ?? null, effect: body.effect, match: body.match, label: body.label ?? "", createdBy: adminId });
      if (result.status !== "ok") throw new ApprovalError("not_found");
      return rows([result.rule])[0]!;
    },
    async updateTeamRule(ruleId: string, body: UpdateApprovalRuleBody): Promise<ApprovalRuleRow> {
      const result = await updateTeamPolicyRule(db, ruleId, body);
      if (result.status !== "ok") throw new ApprovalError("not_found");
      return rows([result.rule])[0]!;
    },
    async removeTeamRule(ruleId: string): Promise<void> {
      if (!(await deleteTeamPolicyRule(db, ruleId))) throw new ApprovalError("not_found");
    },
  };
}
export type ApprovalService = ReturnType<typeof createApprovalService>;

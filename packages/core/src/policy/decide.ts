import {
  ATTACH_FILES_TOOL,
  isRichUiTool,
  AttachFilesArgsSchema,
  DesktopActSchema,
  DesktopBrowserActSchema,
  DesktopFillOnlySchema,
  FETCH_URL_TOOL,
  FORGET_SECRET_TOOL,
  SECRET_REQUEST_TOOL,
  SecretRequestArgsSchema,
  PROVIDER_SESSION_TOOL,
  RECALL_MEMORY_TOOL,
  REMOTE_AGENT_TOOL,
  RUN_AGENT_TOOL,
  SANDBOX_COMMAND_TOOLS,
  SKILL_WRITE_TOOLS,
  TEACH_PROTECTED_INPUT_TOOL,
  TASK_TOOLS,
  WEB_SEARCH_TOOL,
  USER_COMPUTER_COMMAND_TOOL, USER_COMPUTER_STOP_TOOL, isUserComputerScreenAction,
  desktopDocumentPath,
  effectiveSandboxCommands,
  workspaceUploadPath,
  policyEffectRank,
  type DecidingRule,
  type Policy,
  type PolicyContext,
  type PolicyDecision,
  type PolicyDecisionKind,
  type PolicyDecisionSource,
  type PolicyEffect,
  type ReviewVerdict,
  type ToolPolicyMode,
} from "@ownbot/contracts";
import { boundaryContext, boundaryHit, describeBoundaryRefusal } from "./boundaries.ts";
import { failedReview, type Reviewer } from "./review.ts";
import { invalidRuleIds, strictestRule, type MatchedRule, type RuleTarget } from "./rules.ts";
import { SAFETY_REASONS, reachesOutside, safetyRequirement } from "./safety.ts";

export interface DecideInput {
  policy: Policy;
  context: PolicyContext;
  /** The call's arguments: read by the safety requirements and shown to the reviewer, never trusted. */
  args: unknown;
  mode: ToolPolicyMode;
  askForEffectsByDefault?: boolean;
  /** A host setting authorizes the default for this background skill write. */
  allowAutomaticSkillLearning?: boolean;
  /** Asked when auto-review or a pre_approved rule applies; absent, a review fails closed. */
  reviewer?: Reviewer;
}

/** What a rule's effect decides, once nothing before it has. */
const RULE_DECISION: Readonly<Record<PolicyEffect, PolicyDecisionKind>> = {
  allow: "allow",
  pre_approved: "allow",
  ask: "ask",
  hand_off: "hand_off",
  deny: "deny",
};

const RULE_REASONS: Readonly<Record<PolicyEffect, string>> = {
  allow: "A rule allows this kind of action.",
  pre_approved: "The person asked for this exact action in this run.",
  ask: "A rule asks before this kind of action.",
  hand_off: "A rule hands this kind of action to the person.",
  deny: "A rule says bots never do this.",
};

function named(match: MatchedRule | null): DecidingRule | null {
  return match ? { id: match.rule.id, label: match.rule.label } : null;
}

/** Rules that apply: the team's always, the person's own only while members may set rules. */
function rulesOf(policy: Policy) {
  return { team: policy.teamRules, personal: policy.team.memberRules ? policy.personalRules : [] };
}

function sandboxCommands(policy: Policy, tool: string) {
  return SANDBOX_COMMAND_TOOLS.includes(tool) ? effectiveSandboxCommands(policy.preferences.sandboxCommands, policy.team.sandboxCommandsCap) : null;
}

/**
 * Decides one action, layer by layer (OpenBot computer/policy.ts and approvals/policy.ts):
 * 1. Boundaries: a matching rule (a broken one matches) refuses, or in Trial mode is noted and the
 *    decision goes on.
 * 2. Built-in safety requirements: hand the action to the person.
 * 3. "Commands on the bot's computer" (the person's setting under the team cap): never refuses.
 *    Ask yields to stricter rules or a matching personal allow for this bot when the cap is allow.
 * 4. The strictest team or personal rule: deny and hand_off decide at once.
 * 5. The reviewer, when auto-review is on (or required by the team) for an action that is not a read,
 *    or when a pre_approved rule matched: its safety category hands off; with auto-review on, its
 *    verdict can ask or hand off.
 * 6. The remaining rule (ask, pre_approved, allow), then "Ask before making changes" for an action
 *    that is not a read. Native web reads proceed and native file edits ask by default.
 *    Other actions follow the deployment default (always_allow: allow; rules: deny).
 */
export async function decideAction(input: DecideInput): Promise<PolicyDecision> {
  const { policy, context, mode } = input;
  const { team, personal } = rulesOf(policy);
  const invalid = invalidRuleIds([...team, ...personal]);
  let trial: DecidingRule | null = null;
  const decided = (decision: PolicyDecisionKind, source: PolicyDecisionSource, reason: string, rule: DecidingRule | null = null, review: ReviewVerdict | null = null): PolicyDecision =>
    ({ decision, source, rule, reason, trial, review, invalidRuleIds: invalid });

  const attachment = context.tool === ATTACH_FILES_TOOL ? AttachFilesArgsSchema.safeParse(input.args) : undefined;
  const browser = context.tool === "browser_act" ? DesktopBrowserActSchema.safeParse(input.args) : undefined;
  const desktop = context.tool === "computer_act" ? DesktopActSchema.safeParse(input.args) : undefined;
  const uploads = browser?.success ? browser.data.actions.flatMap((action) => action.kind === "upload"
    ? action.paths.map(workspaceUploadPath) : []) : [];
  const documents = desktop?.success ? desktop.data.actions.flatMap((action) => {
    const path = action.kind === "open_app" ? desktopDocumentPath(action) : undefined;
    return path === undefined ? [] : [path];
  }) : [];
  const paths = attachment?.success ? attachment.data.paths : [...uploads, ...documents].map((path) =>
    path.split("/").filter((segment) => segment && segment !== ".").join("/"));
  for (const path of paths.length ? paths : [context.path]) {
    const target = path === undefined ? context : { ...context, path };
    const boundary = boundaryHit(policy.boundaries.rules, boundaryContext(target));
    if (!boundary) continue;
    if (policy.boundaries.mode === "enforce") return decided("deny", "boundary", describeBoundaryRefusal(target, boundary), boundary.rule);
    trial = boundary.rule;
    break;
  }

  // Dialling the bot's own remote agent carries the whole conversation: never a safety match or a review.
  const ownAgent = context.tool === REMOTE_AGENT_TOOL || context.tool === PROVIDER_SESSION_TOOL;
  const savedApiRequest = context.tool === SECRET_REQUEST_TOOL ? SecretRequestArgsSchema.safeParse(input.args) : undefined;
  const safetyArgs = savedApiRequest?.success ? { ...savedApiRequest.data, name: undefined } : input.args;
  const safety = ownAgent ? null : safetyRequirement(context, safetyArgs);
  if (safety) return decided("hand_off", "safety", safety.reason);

  let matched = strictestRule(context, team, personal);
  const savedLogin = context.tool === "browser_act" && DesktopFillOnlySchema.safeParse(input.args).success;
  const commands = savedLogin ? null : sandboxCommands(policy, context.tool === RUN_AGENT_TOOL && context.command !== undefined ? "run_command" : context.tool);
  if (commands === "never") return decided("deny", "sandbox_commands", "Commands on the bot's computer are turned off.");
  if (commands === "ask" && (!matched || policyEffectRank(matched.effect) <= policyEffectRank("ask"))) {
    // An allow cap means Ask came from the person's preference. Only their own bot-scoped allow
    // represents consent to skip that prompt for this bot. Look past tied team and all-bots allows
    // so those broader rules cannot mask the specific consent.
    const botAllow = matched?.effect === "allow" && policy.team.sandboxCommandsCap === "allow"
      ? strictestRule(context, [], personal.filter((rule) => rule.botId === context.botId))
      : null;
    if (botAllow?.effect !== "allow") {
      return decided("ask", "sandbox_commands", "Commands on the bot's computer are asked about first.");
    }
    matched = botAllow;
  }
  if (matched?.effect === "deny" || matched?.effect === "hand_off") {
    return decided(RULE_DECISION[matched.effect], matched.layer, RULE_REASONS[matched.effect], named(matched));
  }

  const nativeWebRead = context.nativeProviderTool && context.intent === "fetch" &&
    (context.tool === FETCH_URL_TOOL || context.tool === WEB_SEARCH_TOOL);
  const autoReview = (policy.preferences.autoReview || policy.team.requireAutoReview) && context.intent !== "read" && !nativeWebRead && !ownAgent;
  const review = autoReview || matched?.effect === "pre_approved"
    ? await (input.reviewer?.({ context, args: isRichUiTool(context.tool) ? {} : input.args, rule: matched ? { effect: matched.effect, layer: matched.layer } : null })
      ?? Promise.resolve(failedReview("No reviewer is available, so this needs approval.")))
    : null;
  if (review && !review.failedClosed && review.safety !== "none" && reachesOutside(context)) {
    return decided("hand_off", "safety", SAFETY_REASONS[review.safety], null, review);
  }
  if (review && autoReview) {
    if (review.verdict === "hand_off") return decided("hand_off", "auto_review", review.reason, named(matched), review);
    if (review.verdict === "needs_approval") return decided("ask", "auto_review", review.reason, named(matched), review);
  }

  if (matched?.effect === "pre_approved" && !(review?.preApproved && !review.failedClosed)) {
    return decided("ask", matched.layer, "A rule allows this only when the person asked for it, and this run's request did not.", named(matched), review);
  }
  if (matched) return decided(RULE_DECISION[matched.effect], matched.layer, RULE_REASONS[matched.effect], named(matched), review);

  if (savedLogin) return decided("allow", "default", "The owner saved the login for its website.", null, review);

  if (context.tool === RUN_AGENT_TOOL) {
    // Matching named provider rules are evaluated with other rules above.
    if (context.nativeProviderTool === "internal" && context.intent === "read") {
      return mode === "rules"
        ? decided("deny", "default", "No rule allows this action.")
        : decided("allow", "default", "The tool only affects the provider's current session.");
    }
    return decided("ask", "default", "Review this provider tool before it runs.");
  }
  if (context.tool === ATTACH_FILES_TOOL) {
    return decided("ask", "default", "Review these files before sharing them in chat.");
  }
  if (context.tool === TEACH_PROTECTED_INPUT_TOOL && context.initiator === "person") {
    return decided("ask", "default", "Confirm sending protected input to the computer.");
  }
  if (context.tool === RECALL_MEMORY_TOOL) {
    return decided("ask", "default", "Review the query before it is sent to the embeddings service.");
  }
  if (context.tool === SECRET_REQUEST_TOOL || context.tool === FORGET_SECRET_TOOL) {
    return decided("ask", "default", "Review this use of the vault.", null, review);
  }
  if (SKILL_WRITE_TOOLS.includes(context.tool)) {
    if (input.allowAutomaticSkillLearning && context.initiator === "bot" && !policy.preferences.askBeforeChanges) {
      return decided("allow", "default", "The host enabled automatic skill learning.");
    }
    return decided("ask", "default", "Review this skill revision before it is saved.");
  }

  if (nativeWebRead) return decided("allow", "default", "The provider is reading public web information.");
  if (policy.preferences.askBeforeChanges && context.intent !== "read" && context.tool !== USER_COMPUTER_COMMAND_TOOL && context.tool !== USER_COMPUTER_STOP_TOOL && !isUserComputerScreenAction(context.tool)) {
    return decided("ask", "ask_before_changes", "You asked to review changes before they happen.", null, review);
  }
  if (context.nativeProviderTool && context.tool === "write_file" && context.intent === "write") {
    return decided("ask", "default", "Review this file change before it runs.", null, review);
  }
  if (isRichUiTool(context.tool)) return decided("allow", "default", "The bot may show rich content in this chat.", null, review);
  if (mode !== "rules" && TASK_TOOLS.some((tool) => tool === context.tool)) return decided("allow", "default", "The bot may manage task work.", null, review);
  if (input.askForEffectsByDefault && context.intent !== "read") {
    return decided("ask", "default", "Review this host tool before it runs for the external agent.", null, review);
  }
  if (mode === "rules") return decided("deny", "default", "No rule allows this action.", null, review);
  return decided("allow", review ? "auto_review" : "default", review ? review.reason : "No rule or setting asks about this.", null, review);
}

/**
 * Whether a tool is offered to the model at all: hidden only when it could never run whatever its
 * arguments (a deny rule, commands turned off, or no rule allowing it under the rules default).
 * Boundaries, safety and the reviewer depend on arguments, so every call is decided again.
 */
export function offeredToModel(policy: Policy, context: RuleTarget, mode: ToolPolicyMode): boolean {
  const commands = sandboxCommands(policy, context.tool);
  if (commands === "never" && context.tool !== "browser_act") return false;
  const { team, personal } = rulesOf(policy);
  const matched = strictestRule(context, team, personal);
  if (matched) return matched.effect !== "deny";
  // "Ask every time" asks whatever the default, as decideAction does.
  return isRichUiTool(context.tool) || context.tool === ATTACH_FILES_TOOL || context.tool === "browser_act" || context.tool === RECALL_MEMORY_TOOL ||
    context.tool === SECRET_REQUEST_TOOL || context.tool === FORGET_SECRET_TOOL || commands === "ask" || mode !== "rules" ||
    (policy.preferences.askBeforeChanges && context.intent !== "read" && context.tool !== USER_COMPUTER_COMMAND_TOOL && context.tool !== USER_COMPUTER_STOP_TOOL && !isUserComputerScreenAction(context.tool));
}

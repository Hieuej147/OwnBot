import type { AuditRow, AuditView, InitiatorKind, PolicyEffect, SandboxCommandPolicy } from "@ownbot/contracts";

/** The saved views of the trail, in tab order (OpenBot Audit). */
export const AUDIT_VIEW_LABELS: Readonly<Record<AuditView, string>> = {
  everything: "Everything",
  blocked: "Blocked",
  asked: "Waited for a person",
  did_not_happen: "Did not happen",
  nobody_watching: "Nobody watching",
  trial: "Trial matches",
};

export const INITIATOR_LABELS: Readonly<Record<InitiatorKind, string>> = {
  person: "A person in a chat",
  routine: "A routine",
  bot: "Another bot",
};

/** An approval rule's behaviour, as the Approvals pages name it (OpenBot wording; deny is "Never"). */
export const EFFECT_LABELS: Readonly<Record<PolicyEffect, string>> = {
  allow: "Take action without asking",
  pre_approved: "Take action if pre-approved",
  ask: "Ask before taking action",
  hand_off: "Hand off to you",
  // OwnBot keeps "deny" rules (OpenBot has none in Approvals).
  deny: "Never",
};

export const SANDBOX_COMMAND_LABELS: Readonly<Record<SandboxCommandPolicy, string>> = {
  allow: "Always allow",
  ask: "Ask every time",
  never: "Never",
};

const SOURCE_LABELS: Readonly<Record<string, string>> = {
  boundary: "Boundaries",
  safety: "Safety requirement",
  sandbox_commands: "Commands setting",
  team_rule: "Team rule",
  rule: "Personal rule",
  auto_review: "Auto-review",
  ask_before_changes: "Ask before changes",
  default: "Everything else",
  approval: "A person's answer",
  unknown_tool: "Unknown tool",
  user_request: "A person's request",
  lifecycle: "Computer lifecycle",
  configuration: "Configuration",
  provider_observation: "Provider activity",
  deny: "Rule",
  ask: "Rule",
  allow: "Rule",
  no_policy: "No policy",
};

/** Who or what decided a row, with the rule's name when one did. */
export function decidedBy(row: Pick<AuditRow, "decisionSource" | "ruleLabel">): string {
  const source = SOURCE_LABELS[row.decisionSource] ?? row.decisionSource;
  return row.ruleLabel ? `${source}: ${row.ruleLabel}` : source;
}

export const DECISION_LABELS: Readonly<Record<AuditRow["outcome"], string>> = {
  allowed: "Allowed",
  asked: "Asked",
  handed_off: "Handed to the person",
  denied: "Blocked",
  failed: "Did not happen",
  observed: "Observed",
};

/** A date input's value (local day) as the start or the end of that day, in ISO form. */
export function dayBound(value: string, edge: "start" | "end"): string | undefined {
  if (!/^\d{4}-\d{2}-\d{2}$/.test(value)) return undefined;
  const date = new Date(`${value}T${edge === "start" ? "00:00:00.000" : "23:59:59.999"}`);
  return Number.isNaN(date.getTime()) ? undefined : date.toISOString();
}

/** The local day of an ISO time, for a date input. */
export function dayOf(iso: string | undefined): string {
  if (!iso) return "";
  const date = new Date(iso);
  if (Number.isNaN(date.getTime())) return "";
  const pad = (n: number) => String(n).padStart(2, "0");
  return `${date.getFullYear()}-${pad(date.getMonth() + 1)}-${pad(date.getDate())}`;
}

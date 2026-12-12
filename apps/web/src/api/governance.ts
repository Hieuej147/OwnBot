import {
  ApprovalInboxSchema,
  ApprovalPreferencesResponseSchema,
  ApprovalRuleResponseSchema,
  ApprovalsResponseSchema,
  BoundariesResponseSchema,
  BoundaryDryRunResponseSchema,
  BoundaryRuleResponseSchema,
  TeamApprovalSettingsResponseSchema,
  TeamApprovalsResponseSchema,
  type AnswerApprovalBody,
  type ApprovalInboxItem,
  type ApprovalPreferences,
  type ApprovalRuleRow,
  type ApprovalsResponse,
  type BoundariesResponse,
  type BoundaryDryRunResponse,
  type BoundaryMode,
  type BoundaryRuleRow,
  type CreateApprovalRuleBody,
  type TeamApprovalSettings,
  type TeamApprovalsResponse,
  type UpdateApprovalRuleBody,
} from "@ownbot/contracts";
import { apiJson, apiNoContent } from "./client";

const json = (method: string, body: unknown): RequestInit => ({ method, headers: { "content-type": "application/json" }, body: JSON.stringify(body) });
const id = (value: string) => encodeURIComponent(value);

// Admin → Boundaries.
export async function getBoundaries(): Promise<BoundariesResponse> {
  return BoundariesResponseSchema.parse(await apiJson("/api/admin/boundaries"));
}
export async function setBoundaryMode(mode: BoundaryMode): Promise<BoundariesResponse> {
  return BoundariesResponseSchema.parse(await apiJson("/api/admin/boundaries/mode", json("PUT", { mode })));
}
export async function addBoundaryRule(label: string, expression: string): Promise<BoundaryRuleRow> {
  return BoundaryRuleResponseSchema.parse(await apiJson("/api/admin/boundaries/rules", json("POST", { label, expression }))).rule;
}
export async function removeBoundaryRule(ruleId: string): Promise<void> {
  await apiNoContent(`/api/admin/boundaries/rules/${id(ruleId)}`, { method: "DELETE" });
}
export async function dryRunBoundary(expression: string): Promise<BoundaryDryRunResponse> {
  return BoundaryDryRunResponseSchema.parse(await apiJson("/api/admin/boundaries/dry-run", json("POST", { expression })));
}

// Admin → Approvals.
export async function getTeamApprovals(): Promise<TeamApprovalsResponse> {
  return TeamApprovalsResponseSchema.parse(await apiJson("/api/admin/approvals"));
}
export async function setTeamApprovals(changes: Partial<TeamApprovalSettings>): Promise<TeamApprovalSettings> {
  return TeamApprovalSettingsResponseSchema.parse(await apiJson("/api/admin/approvals/settings", json("PATCH", changes))).team;
}

/** Rules of one layer: the person's own (`/api/approvals/rules`) or the team's (`/api/admin/approvals/rules`). */
export type RuleLayer = "personal" | "team";
const rulesPath = (layer: RuleLayer) => (layer === "team" ? "/api/admin/approvals/rules" : "/api/approvals/rules");
export async function addApprovalRule(layer: RuleLayer, body: CreateApprovalRuleBody): Promise<ApprovalRuleRow> {
  return ApprovalRuleResponseSchema.parse(await apiJson(rulesPath(layer), json("POST", body))).rule;
}
export async function updateApprovalRule(layer: RuleLayer, ruleId: string, body: UpdateApprovalRuleBody): Promise<ApprovalRuleRow> {
  return ApprovalRuleResponseSchema.parse(await apiJson(`${rulesPath(layer)}/${id(ruleId)}`, json("PATCH", body))).rule;
}
export async function removeApprovalRule(layer: RuleLayer, ruleId: string): Promise<void> {
  await apiNoContent(`${rulesPath(layer)}/${id(ruleId)}`, { method: "DELETE" });
}

// Settings → Approvals.
export async function getApprovals(): Promise<ApprovalsResponse> {
  return ApprovalsResponseSchema.parse(await apiJson("/api/approvals"));
}
export async function setApprovalPreferences(changes: Partial<ApprovalPreferences>): Promise<ApprovalPreferences> {
  return ApprovalPreferencesResponseSchema.parse(await apiJson("/api/approvals/preferences", json("PATCH", changes))).preferences;
}
export async function getApprovalInbox(): Promise<ApprovalInboxItem[]> {
  return ApprovalInboxSchema.parse(await apiJson("/api/approvals/inbox")).items;
}
export async function answerApproval(interruptId: string, answer: AnswerApprovalBody): Promise<void> {
  await apiJson(`/api/approvals/inbox/${id(interruptId)}/answer`, json("POST", answer));
}

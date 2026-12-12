import { eq, sql } from "drizzle-orm";
import {
  DEFAULT_APPROVAL_PREFERENCES,
  DEFAULT_TEAM_APPROVAL_SETTINGS,
  type ApprovalPreferences,
  type BoundaryMode,
  type TeamApprovalSettings,
} from "@ownbot/contracts";
import type { Db, DbTransaction } from "../client.ts";
import { approvalPreferences, policySettings } from "../schema.ts";

export interface GovernanceSettings {
  boundaryMode: BoundaryMode;
  team: TeamApprovalSettings;
}

/** The deployment's settings; the defaults until an administrator changed one. */
export async function getGovernanceSettings(db: Db | DbTransaction): Promise<GovernanceSettings> {
  const [row] = await db.select().from(policySettings).where(eq(policySettings.id, true)).limit(1);
  if (!row) return { boundaryMode: "enforce", team: { ...DEFAULT_TEAM_APPROVAL_SETTINGS } };
  return {
    boundaryMode: row.boundaryMode,
    team: { memberRules: row.memberRules, requireAutoReview: row.requireAutoReview, sandboxCommandsCap: row.sandboxCommandsCap },
  };
}

/** Changes some of the deployment's settings (one row, written in place). */
export async function updateGovernanceSettings(
  db: Db,
  input: { boundaryMode?: BoundaryMode; team?: Partial<TeamApprovalSettings>; updatedBy: string },
): Promise<GovernanceSettings> {
  const changes = {
    ...(input.boundaryMode !== undefined ? { boundaryMode: input.boundaryMode } : {}),
    ...(input.team?.memberRules !== undefined ? { memberRules: input.team.memberRules } : {}),
    ...(input.team?.requireAutoReview !== undefined ? { requireAutoReview: input.team.requireAutoReview } : {}),
    ...(input.team?.sandboxCommandsCap !== undefined ? { sandboxCommandsCap: input.team.sandboxCommandsCap } : {}),
    updatedBy: input.updatedBy,
    updatedAt: sql`now()`,
  };
  await db.insert(policySettings).values({ id: true, ...changes }).onConflictDoUpdate({ target: policySettings.id, set: changes });
  return getGovernanceSettings(db);
}

/** A person's own settings; the defaults until they changed one. */
export async function getApprovalPreferences(db: Db | DbTransaction, userId: string): Promise<ApprovalPreferences> {
  const [row] = await db.select().from(approvalPreferences).where(eq(approvalPreferences.userId, userId)).limit(1);
  return row
    ? { askBeforeChanges: row.askBeforeChanges, autoReview: row.autoReview, sandboxCommands: row.sandboxCommands }
    : { ...DEFAULT_APPROVAL_PREFERENCES };
}

export async function updateApprovalPreferences(db: Db, userId: string, changes: Partial<ApprovalPreferences>): Promise<ApprovalPreferences> {
  const set = { ...changes, updatedAt: sql`now()` };
  await db.insert(approvalPreferences).values({ userId, ...changes }).onConflictDoUpdate({ target: approvalPreferences.userId, set });
  return getApprovalPreferences(db, userId);
}

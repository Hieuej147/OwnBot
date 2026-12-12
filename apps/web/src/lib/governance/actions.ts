import { ApiError } from "../../api/client";

export { type AuditScope, downloadAudit } from "../../api/audit";
export { dryRunBoundary } from "../../api/governance";

/** Why a Boundaries rule was not saved, in words. */
export function boundarySaveError(error: unknown): string {
  if (error instanceof ApiError && typeof error.body === "object" && error.body !== null) {
    const body = error.body as { error?: unknown; reason?: unknown };
    if (body.error === "invalid_expression" && typeof body.reason === "string") return body.reason;
    if (body.error === "boundary_limit") return "This deployment already has the most rules it can hold.";
  }
  return "The rule was not saved. Try again.";
}

/** Why an approval rule was not saved, in words; null when nothing failed. */
export function ruleError(error: unknown): string | null {
  if (error === null) return null;
  if (error instanceof ApiError && error.status === 400) return "That rule could never match: check the tool and site names.";
  if (error instanceof ApiError && error.status === 409) return "Your team has switched personal rules off.";
  return "The rule was not saved. Try again.";
}

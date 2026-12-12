import { AUDIT_EXPORT_TRUNCATED_HEADER, AuditListSchema, type AuditList } from "@ownbot/contracts";
import type { AuditFilters } from "../app/routes";
import { apiFetch, apiJson } from "./client";

/** Whose trail: the signed-in person's own, or everyone's (administrators only). */
export type AuditScope = "mine" | "everyone";

const base = (scope: AuditScope) => (scope === "mine" ? "/api/audit" : "/api/admin/audit");

function search(filters: AuditFilters & { limit?: number; cursor?: string | undefined }, scope: AuditScope): string {
  const params = new URLSearchParams();
  for (const [key, value] of Object.entries(filters)) {
    if (value === undefined || value === "" || (key === "userId" && scope === "mine")) continue;
    params.set(key, String(value));
  }
  const text = params.toString();
  return text ? `?${text}` : "";
}

export async function listAudit(scope: AuditScope, filters: AuditFilters & { limit?: number; cursor?: string | undefined }): Promise<AuditList> {
  return AuditListSchema.parse(await apiJson<unknown>(`${base(scope)}${search(filters, scope)}`));
}

export interface AuditDownload {
  blob: Blob;
  /** The trail had more rows than one export carries; the file holds the newest. */
  truncated: boolean;
}

/** The trail with these filters as CSV (the export itself is recorded in the trail). */
export async function downloadAudit(scope: AuditScope, filters: AuditFilters): Promise<AuditDownload> {
  const path = `${base(scope)}/export${search(filters, scope)}`;
  const response = await apiFetch(path);
  if (!response.ok) throw new Error(`GET ${path} failed: ${response.status}`);
  return { blob: await response.blob(), truncated: response.headers.get(AUDIT_EXPORT_TRUNCATED_HEADER) === "true" };
}

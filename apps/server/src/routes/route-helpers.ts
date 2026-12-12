import type { Context } from "hono";
import { AUDIT_EXPORT_TRUNCATED_HEADER } from "@ownbot/contracts";
import type { AuditExport } from "../services/audit.ts";
import { parseBotId } from "./bots.ts";

/** A rule id from the path; a malformed one names nothing (masked 404). */
export function ruleId(c: Context, onMissing: () => Error): string {
  const id = parseBotId(c.req.param("ruleId") ?? "");
  if (!id) throw onMissing();
  return id;
}

/** A CSV download of the trail; a cut export says so in its header. */
export function csvResponse(c: Context, name: string, exported: AuditExport): Response {
  c.header("Content-Type", "text/csv; charset=utf-8");
  c.header("Content-Disposition", `attachment; filename="${name}"`);
  c.header("Cache-Control", "no-store");
  if (exported.truncated) c.header(AUDIT_EXPORT_TRUNCATED_HEADER, "true");
  return c.body(exported.csv);
}

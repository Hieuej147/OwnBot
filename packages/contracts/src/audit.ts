import { z } from "zod";
import { AUDIT_DECISIONS, AUDIT_DECISION_SOURCES, AUDIT_EVENT_TYPES, AUDIT_INITIATOR_KINDS } from "./audit-events.ts";
import { INITIATOR_KINDS } from "./policy.ts";

export const AUDIT_OUTCOMES = ["allowed", "asked", "handed_off", "denied", "failed", "observed"] as const;
export const AuditOutcomeSchema = z.enum(AUDIT_OUTCOMES);
export type AuditOutcome = z.infer<typeof AuditOutcomeSchema>;
/** Failures take precedence; an allow records permission, not proof of successful execution. */
export function auditOutcome(row: { eventType: string; decision: string; errorName: string | null }): AuditOutcome {
  if (row.eventType === "action.failed" || row.errorName !== null) return "failed";
  switch (row.decision) {
    case "deny": return "denied";
    case "ask": return "asked";
    case "hand_off": return "handed_off";
    case "observed": return "observed";
    default: return "allowed";
  }
}

/**
 * Saved views of the trail (OpenBot Audit): everything; blocked (refused, by any rule); asked (the
 * bot waited for a person: ask or hand-off); did_not_happen (allowed, then failed); nobody_watching
 * (started by a routine or another bot, not a person in a chat); trial (a Boundaries rule matched in
 * Trial mode and the action went on).
 */
export const AUDIT_VIEWS = ["everything", "blocked", "asked", "did_not_happen", "nobody_watching", "trial"] as const;
export type AuditView = (typeof AUDIT_VIEWS)[number];

/** Most rows one CSV export carries; a longer trail is cut and says so (X-Audit-Export-Truncated). */
export const AUDIT_EXPORT_MAX_ROWS = 5_000;
export const AUDIT_EXPORT_TRUNCATED_HEADER = "X-Audit-Export-Truncated";

const one = <T extends z.ZodTypeAny>(schema: T) => z.preprocess((value) => Array.isArray(value) && value.length === 1 ? value[0] : value, schema);

const filters = {
  // UUID validation and ownership share a masked 404 in the service.
  botId: one(z.string().optional()), threadId: one(z.string().optional()), runId: one(z.string().optional()),
  outcome: one(AuditOutcomeSchema.optional()), tool: one(z.string().trim().min(1).max(128).optional()),
  view: one(z.enum(AUDIT_VIEWS).default("everything")),
  initiator: one(z.enum(INITIATOR_KINDS).optional()),
  from: one(z.string().datetime({ offset: true }).optional()),
  to: one(z.string().datetime({ offset: true }).optional()),
};
const page = { cursor: one(z.string().optional()), limit: one(z.coerce.number().int().min(1).max(100).default(50)) };
const ordered = (query: { from?: string | undefined; to?: string | undefined }) => !query.from || !query.to || Date.parse(query.from) <= Date.parse(query.to);

/** A person's own trail (Settings → Audit). */
export const AuditQuerySchema = z.object({ ...filters, ...page }).strict().refine(ordered, { message: "from is after to" });
export type AuditQuery = z.infer<typeof AuditQuerySchema>;
/** The same filters for a CSV export, which has no pages. */
export const AuditExportQuerySchema = z.object(filters).strict().refine(ordered, { message: "from is after to" });
export type AuditExportQuery = z.infer<typeof AuditExportQuerySchema>;

/** Everyone's trail (Admin → Audit): the same filters, and whose rows. */
export const AdminAuditQuerySchema = z.object({ ...filters, ...page, userId: one(z.string().optional()) }).strict().refine(ordered, { message: "from is after to" });
export type AdminAuditQuery = z.infer<typeof AdminAuditQuerySchema>;
export const AdminAuditExportQuerySchema = z.object({ ...filters, userId: one(z.string().optional()) }).strict().refine(ordered, { message: "from is after to" });
export type AdminAuditExportQuery = z.infer<typeof AdminAuditExportQuerySchema>;

/**
 * One row of the trail as it was written. `intent` is plain text: audit_events.intent has no check
 * constraint and the trail is append-only, so a row an earlier version wrote with an intent this one
 * no longer has (`coordination`) must still be listed rather than fail the whole page.
 */
export const AuditRowSchema = z.object({
  id: z.string().uuid(), userId: z.string().uuid(), botId: z.string().uuid().nullable(), threadId: z.string().uuid().nullable(), runId: z.string().uuid().nullable(),
  eventType: z.enum(AUDIT_EVENT_TYPES), action: z.string(), intent: z.string(), decision: z.enum(AUDIT_DECISIONS),
  decisionSource: z.enum(AUDIT_DECISION_SOURCES), ruleLabel: z.string().nullable(), reason: z.string().nullable(),
  trialRuleLabel: z.string().nullable(), initiatorKind: z.enum(AUDIT_INITIATOR_KINDS),
  carriedOut: z.boolean(), outcome: AuditOutcomeSchema, createdAt: z.string().datetime(),
});
export type AuditRow = z.infer<typeof AuditRowSchema>;
export const AuditListSchema = z.object({ events: z.array(AuditRowSchema), nextCursor: z.string().uuid().nullable() });
export type AuditList = z.infer<typeof AuditListSchema>;

import {
  AUDIT_EXPORT_MAX_ROWS,
  AuditListSchema,
  BotIdSchema,
  auditOutcome,
  type AdminAuditExportQuery,
  type AdminAuditQuery,
  type AuditExportQuery,
  type AuditList,
  type AuditQuery,
  type AuditRow,
} from "@ownbot/contracts";
import { type AuditEvent, type AuditFilters, type Db, getAccessibleBot, getThreadForUser, insertAuditEvent, listAuditEvents, listDeploymentAuditEvents } from "@ownbot/db";

export class AuditError extends Error {
  constructor(readonly code: "not_found") { super(code); this.name = "AuditError"; }
}

function id(value: string | undefined): string | undefined {
  if (value === undefined) return undefined;
  const parsed = BotIdSchema.safeParse(value);
  if (!parsed.success) throw new AuditError("not_found");
  return parsed.data.toLowerCase();
}

function toRow(event: AuditEvent): AuditRow {
  return {
    id: event.id, userId: event.userId, botId: event.botId, threadId: event.threadId, runId: event.runId,
    eventType: event.eventType, action: event.action, intent: event.intent, decision: event.decision,
    decisionSource: event.decisionSource, ruleLabel: event.ruleLabel, reason: event.reason, trialRuleLabel: event.trialRuleLabel,
    initiatorKind: event.initiatorKind, carriedOut: event.carriedOut, outcome: auditOutcome(event), createdAt: event.createdAt.toISOString(),
  };
}

const CSV_COLUMNS = ["When", "Person", "Bot", "Thread", "Run", "Event", "Action", "Intent", "Started by", "Decision", "Decided by", "Rule", "Reason", "Trial rule", "Outcome"] as const;

/**
 * One CSV cell: quoted, quotes doubled, and a value a spreadsheet would read as a formula (=, +, -, @,
 * tab, carriage return) prefixed with an apostrophe (OpenBot "Taking the trail out").
 */
export function csvCell(value: string | null): string {
  const text = value ?? "";
  const safe = /^[=+\-@\t\r]/.test(text) ? `'${text}` : text;
  return `"${safe.replaceAll('"', '""')}"`;
}

export function auditCsv(rows: readonly AuditRow[]): string {
  const lines = rows.map((row) => [
    row.createdAt, row.userId, row.botId, row.threadId, row.runId, row.eventType, row.action, row.intent, row.initiatorKind,
    row.decision, row.decisionSource, row.ruleLabel, row.reason, row.trialRuleLabel, row.outcome,
  ].map(csvCell).join(","));
  return [CSV_COLUMNS.map(csvCell).join(","), ...lines].join("\r\n") + "\r\n";
}

export interface AuditExport {
  csv: string;
  rowCount: number;
  truncated: boolean;
}

function filters(query: AuditExportQuery): AuditFilters {
  return {
    view: query.view,
    ...(query.tool ? { tool: query.tool } : {}),
    ...(query.outcome ? { outcome: query.outcome } : {}),
    ...(query.initiator ? { initiator: query.initiator } : {}),
    ...(query.from ? { from: new Date(query.from) } : {}),
    ...(query.to ? { to: new Date(query.to) } : {}),
  };
}

export function createAuditService(db: Db) {
  /** The ids of a person's own filters, each checked as theirs (a stranger's id is a masked 404). */
  async function ownFilters(userId: string, query: AuditExportQuery): Promise<AuditFilters> {
    const botId = id(query.botId); const threadId = id(query.threadId); const runId = id(query.runId);
    if (botId && !await getAccessibleBot(db, { botId, userId })) throw new AuditError("not_found");
    if (threadId && !await getThreadForUser(db, { threadId, userId })) throw new AuditError("not_found");
    return { ...filters(query), ...(botId ? { botId } : {}), ...(threadId ? { threadId } : {}), ...(runId ? { runId } : {}) };
  }
  function adminFilters(query: AdminAuditExportQuery): AuditFilters & { userId?: string } {
    const botId = id(query.botId); const threadId = id(query.threadId); const runId = id(query.runId); const userId = id(query.userId);
    return { ...filters(query), ...(botId ? { botId } : {}), ...(threadId ? { threadId } : {}), ...(runId ? { runId } : {}), ...(userId ? { userId } : {}) };
  }
  function page(rows: AuditEvent[], limit: number): AuditList {
    const shown = rows.slice(0, limit);
    return AuditListSchema.parse({ events: shown.map(toRow), nextCursor: rows.length > limit ? shown.at(-1)!.id : null });
  }
  /** At most AUDIT_EXPORT_MAX_ROWS rows; the export itself is recorded (audit.exported) before it is handed out. */
  async function exported(actorId: string, view: string, rows: AuditEvent[]): Promise<AuditExport> {
    const truncated = rows.length > AUDIT_EXPORT_MAX_ROWS;
    const kept = rows.slice(0, AUDIT_EXPORT_MAX_ROWS);
    await insertAuditEvent(db, {
      userId: actorId, botId: null, threadId: null, runId: null, toolCallId: null, initiatorKind: "person",
      eventType: "audit.exported", action: "audit.export", intent: "read", decision: "allow", decisionSource: "user_request",
      ruleId: null, ruleLabel: null, carriedOut: false, decidedEventId: null, errorName: null,
      target: { view, rowCount: String(kept.length), truncated: String(truncated) },
    });
    return { csv: auditCsv(kept.map(toRow)), rowCount: kept.length, truncated };
  }
  return {
    async list(userId: string, query: AuditQuery): Promise<AuditList> {
      const cursor = id(query.cursor);
      const rows = await listAuditEvents(db, { userId, ...await ownFilters(userId, query), ...(cursor ? { cursor } : {}), limit: query.limit + 1 });
      return page(rows, query.limit);
    },
    async export(userId: string, query: AuditExportQuery): Promise<AuditExport> {
      const rows = await listAuditEvents(db, { userId, ...await ownFilters(userId, query), limit: AUDIT_EXPORT_MAX_ROWS + 1 });
      return exported(userId, query.view, rows);
    },
    /** Everyone's trail (Admin → Audit); the route checks the role. */
    async adminList(query: AdminAuditQuery): Promise<AuditList> {
      const cursor = id(query.cursor);
      const rows = await listDeploymentAuditEvents(db, { ...adminFilters(query), ...(cursor ? { cursor } : {}), limit: query.limit + 1 });
      return page(rows, query.limit);
    },
    async adminExport(adminId: string, query: AdminAuditExportQuery): Promise<AuditExport> {
      const rows = await listDeploymentAuditEvents(db, { ...adminFilters(query), limit: AUDIT_EXPORT_MAX_ROWS + 1 });
      return exported(adminId, query.view, rows);
    },
  };
}
export type AuditService = ReturnType<typeof createAuditService>;

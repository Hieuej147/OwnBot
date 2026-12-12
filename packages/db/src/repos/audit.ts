import { type SQL, and, desc, eq, gte, inArray, isNotNull, lte, sql } from "drizzle-orm";
import { AuditTargetSchema, auditReason, type AuditOutcome, type AuditView, type InitiatorKind } from "@ownbot/contracts";
import type { Db, DbTransaction } from "../client.ts";
import { type AuditEvent, type NewAuditEvent, auditEvents } from "../schema.ts";

export type AuditEventInput = Omit<NewAuditEvent, "id" | "createdAt">;

/** Runs one bounded cleanup batch. The cutoff and age guard both use the database clock. */
export async function purgeExpiredAuditEvents(db: Db | DbTransaction, retentionDays: number) {
  // A raw statement returns timestamptz as text, so the cutoff is converted here.
  const [batch] = await db.execute<{ count: number; cutoff: string }>(sql`
    insert into public.audit_event_retention (retention_days) values (${retentionDays})
    returning count, cutoff
  `);
  return { count: batch!.count, cutoff: new Date(batch!.cutoff) };
}

/**
 * Appends one audit row in its own statement (autocommit), and returns its id once committed. The
 * target is checked against the closed AuditTargetSchema and its values cut first: a target with
 * any other key throws and nothing is written (the action then does not run).
 */
export async function insertAuditEvent(db: Db | DbTransaction, event: AuditEventInput): Promise<{ id: string }> {
  const target = AuditTargetSchema.parse(event.target ?? {});
  const reason = event.reason == null ? event.reason : auditReason(event.reason);
  const [row] = await db
    .insert(auditEvents)
    .values({ ...event, target, ...(reason !== undefined ? { reason } : {}) })
    .returning({ id: auditEvents.id });
  return row!;
}


/** Most rows one read returns (the CSV export, AUDIT_EXPORT_MAX_ROWS + 1, stays below it). */
const AUDIT_LIST_MAX = 5_001;

/** Filters shared by a person's trail and the deployment's (Admin → Audit). */
export interface AuditFilters {
  /** Narrows to one run: a run id is only unique within its thread. */
  run?: { threadId: string; runId: string };
  limit?: number;
  botId?: string;
  threadId?: string;
  runId?: string;
  tool?: string;
  outcome?: AuditOutcome;
  view?: AuditView;
  initiator?: InitiatorKind;
  /** Inclusive bounds on created_at. */
  from?: Date;
  to?: Date;
  cursor?: string;
  /** Only "action.decided" rows: one per action a bot tried. */
  decisionsOnly?: boolean;
}

export interface ListAuditEventsInput extends AuditFilters {
  userId: string;
}

const OUTCOME = sql`(case when ${auditEvents.eventType} = 'action.failed' or ${auditEvents.errorName} is not null then 'failed' when ${auditEvents.decision} = 'deny' then 'denied' when ${auditEvents.decision} = 'ask' then 'asked' when ${auditEvents.decision} = 'hand_off' then 'handed_off' when ${auditEvents.decision} = 'observed' then 'observed' else 'allowed' end)`;

/** The saved views (contracts AUDIT_VIEWS) as conditions on a row. */
function viewCondition(view: AuditView | undefined): SQL | undefined {
  switch (view) {
    case undefined:
    case "everything": return undefined;
    case "blocked": return eq(auditEvents.decision, "deny");
    case "asked": return and(eq(auditEvents.eventType, "action.decided"), inArray(auditEvents.decision, ["ask", "hand_off"]));
    case "did_not_happen": return sql`${OUTCOME} = 'failed'`;
    case "nobody_watching": return inArray(auditEvents.initiatorKind, ["routine", "bot"]);
    case "trial": return isNotNull(auditEvents.trialRuleId);
  }
}

function filterConditions(input: AuditFilters, userId: string | undefined): SQL | undefined {
  return and(
    userId ? eq(auditEvents.userId, userId) : undefined,
    input.run ? eq(auditEvents.threadId, input.run.threadId) : undefined,
    input.run ? eq(auditEvents.runId, input.run.runId) : undefined,
    input.botId ? eq(auditEvents.botId, input.botId) : undefined,
    input.threadId ? eq(auditEvents.threadId, input.threadId) : undefined,
    input.runId ? eq(auditEvents.runId, input.runId) : undefined,
    input.tool ? eq(auditEvents.action, input.tool) : undefined,
    input.outcome ? sql`${OUTCOME} = ${input.outcome}` : undefined,
    viewCondition(input.view),
    input.decisionsOnly ? eq(auditEvents.eventType, "action.decided") : undefined,
    input.initiator ? eq(auditEvents.initiatorKind, input.initiator) : undefined,
    input.from ? gte(auditEvents.createdAt, input.from) : undefined,
    input.to ? lte(auditEvents.createdAt, input.to) : undefined,
    // Resolve the timestamp in Postgres: serializing it through JS would lose microseconds.
    input.cursor
      ? sql`(${auditEvents.createdAt}, ${auditEvents.id}) < (select created_at, id from ${auditEvents} where id = ${input.cursor}${userId ? sql` and user_id = ${userId}` : sql``})`
      : undefined,
  );
}

async function listWhere(db: Db, input: AuditFilters, userId: string | undefined): Promise<AuditEvent[]> {
  const limit = Math.min(Math.max(Math.trunc(input.limit ?? 100), 1), AUDIT_LIST_MAX);
  return db
    .select()
    .from(auditEvents)
    .where(filterConditions(input, userId))
    .orderBy(desc(auditEvents.createdAt), desc(auditEvents.id))
    .limit(limit);
}

/** The user's audit trail, newest first; never another user's rows. */
export async function listAuditEvents(db: Db, input: ListAuditEventsInput): Promise<AuditEvent[]> {
  return listWhere(db, input, input.userId);
}

/**
 * The deployment's trail, newest first: every user's rows, or one user's. Only for an administrator
 * (the caller checks the role).
 */
export async function listDeploymentAuditEvents(db: Db, input: AuditFilters & { userId?: string }): Promise<AuditEvent[]> {
  return listWhere(db, input, input.userId);
}

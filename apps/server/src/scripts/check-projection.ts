import { pathToFileURL } from "node:url";
import { compareInterrupts, compareProjection } from "@ownbot/core";
import {
  createDb,
  currentDatabaseName,
  inReadOnlyTransaction,
  listThreadInterrupts,
  listThreadOwners,
  loadMessages,
  loadThreadEvents,
} from "@ownbot/db";
import { redactedErrorMessage } from "@ownbot/runner/logging/redact.ts";

/**
 * Read-only check that each thread's event log rebuilds its messages rows (projectMessages, see
 * @ownbot/core compareProjection for what is compared), and agrees with its interrupts (each
 * stored interrupt was sent in its run's RUN_FINISHED and its anchor holds the call, see
 * compareInterrupts). Everything runs in one read-only,
 * repeatable-read transaction (drizzle sends `begin` then `set transaction isolation level
 * repeatable read read only` before any query); nothing is written. Prints mismatching thread
 * ids, never message content.
 *
 *   DATABASE_URL=... tsx apps/server/src/scripts/check-projection.ts --database <name>
 *
 * <name> must be the database DATABASE_URL names: a guard against checking another database than
 * the one meant.
 */

export interface ProjectionReport {
  database: string;
  threads: number;
  /** Threads whose log has only legacy (lower.dot) rows, both kinds, or only AG-UI rows. */
  legacyOnly: number;
  mixed: number;
  agUiOnly: number;
  withoutEvents: number;
  comparedMessages: number;
  comparedInterrupts: number;
  skippedLegacyUsers: number;
  mismatches: Array<{ threadId: string; problems: string[] }>;
}

export class DatabaseNameMismatchError extends Error {
  constructor(expected: string, actual: string) {
    super(`refusing to check database "${actual}": --database names "${expected}"`);
    this.name = "DatabaseNameMismatchError";
  }
}

/** Database name the way postgres.js reads it from a URL: the path without its leading slash. */
function databaseNameOf(url: string): string {
  return decodeURIComponent(new URL(url).pathname.slice(1));
}

export async function checkProjection(input: { url: string; database: string }): Promise<ProjectionReport> {
  const named = databaseNameOf(input.url);
  if (named !== input.database || new URL(input.url).searchParams.has("database")) {
    throw new DatabaseNameMismatchError(input.database, named);
  }

  const handle = createDb(input.url);
  try {
    return await inReadOnlyTransaction(handle.db, async (tx) => {
      const name = await currentDatabaseName(tx);
      if (name !== input.database) throw new DatabaseNameMismatchError(input.database, name);
      const report: ProjectionReport = {
        database: name,
        threads: 0,
        legacyOnly: 0,
        mixed: 0,
        agUiOnly: 0,
        withoutEvents: 0,
        comparedMessages: 0,
        comparedInterrupts: 0,
        skippedLegacyUsers: 0,
        mismatches: [],
      };
      for (const thread of await listThreadOwners(tx)) {
        report.threads += 1;
        const scope = { threadId: thread.id, userId: thread.userId };
        const events = await loadThreadEvents(tx, scope);
        const rows = (await loadMessages(tx, scope)).map((row) => ({
          id: row.id,
          role: row.role,
          content: row.content,
          runId: row.runId,
          parentId: row.parentId,
          createdAt: row.createdAt,
        }));
        const interrupts = await listThreadInterrupts(tx, scope);
        const result = compareProjection(events, rows);
        const problems = [...result.problems, ...compareInterrupts(events, interrupts, rows)];
        if (result.hasLegacyEvents && result.hasAgUiEvents) report.mixed += 1;
        else if (result.hasLegacyEvents) report.legacyOnly += 1;
        else if (result.hasAgUiEvents) report.agUiOnly += 1;
        else report.withoutEvents += 1;
        report.comparedMessages += result.compared;
        report.comparedInterrupts += interrupts.length;
        report.skippedLegacyUsers += result.skippedLegacyUsers;
        if (problems.length > 0) report.mismatches.push({ threadId: thread.id, problems });
      }
      return report;
    });
  } finally {
    await handle.close();
  }
}

export function formatReport(report: ProjectionReport): string {
  const lines = report.mismatches.map(
    (mismatch) => `MISMATCH thread ${mismatch.threadId}: ${mismatch.problems.join("; ")}`,
  );
  lines.push(
    `database ${report.database}: ${report.threads} threads ` +
      `(legacy only ${report.legacyOnly}, mixed ${report.mixed}, AG-UI only ${report.agUiOnly}, ` +
      `no events ${report.withoutEvents}); ${report.comparedMessages} messages and ` +
      `${report.comparedInterrupts} interrupts compared, ` +
      `${report.skippedLegacyUsers} legacy user messages skipped; ` +
      `${report.mismatches.length} threads mismatch`,
  );
  return lines.join("\n");
}

async function main(): Promise<void> {
  const flag = process.argv.indexOf("--database");
  const database = flag === -1 ? undefined : process.argv[flag + 1];
  const url = process.env.DATABASE_URL;
  if (!database || !url) {
    console.error("usage: DATABASE_URL=... tsx check-projection.ts --database <name>");
    process.exit(2);
  }
  const report = await checkProjection({ url, database });
  console.log(formatReport(report));
  process.exit(report.mismatches.length === 0 ? 0 : 1);
}

if (process.argv[1] && import.meta.url === pathToFileURL(process.argv[1]).href) {
  main().catch((error: unknown) => {
    console.error(redactedErrorMessage(error));
    process.exit(2);
  });
}

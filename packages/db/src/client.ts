// Adapted from Rakazo (packages/db/src/client.ts (earlier path)), Apache-2.0. Modified by OwnBot contributors.
import type { ChangeEvent } from "@ownbot/contracts";
import { logEvent } from "@ownbot/contracts/logging/logger.ts";
import { sql } from "drizzle-orm";
import { drizzle, type PostgresJsDatabase } from "drizzle-orm/postgres-js";
import postgres from "postgres";
import { databaseUrl } from "./database-url.ts";
import { readDatabaseSettings } from "./database-settings.ts";
import { instrumentDatabase } from "./metrics.ts";
import { createPoolCheckout, withPoolCheckout } from "./pool-checkout.ts";
import { configureProviderTransactions } from "./provider-transactions.ts";
import * as schema from "./schema.ts";

export { databaseUrl } from "./database-url.ts";

export type Db = PostgresJsDatabase<typeof schema>;
export type DbTransaction = Parameters<Parameters<Db["transaction"]>[0]>[0];

export interface DatabaseHandle {
  db: Db;
  listen(channel: "ownbot_events" | "ownbot_stop" | "ownbot_actor_revoked" | "ownbot_user_computer_removed" | "ownbot_steer" | typeof CHANGE_CHANNEL | typeof ROUTINE_OUTCOME_CHANNEL | typeof JOB_OUTBOX_CHANNEL | typeof INTERACTIVE_RUN_CHANNEL | RunPreviewChannel, notify: (payload: string) => void, ready?: () => void): Promise<{ unlisten(): Promise<void> }>;
  close(): Promise<void>;
}

export const CHANGE_CHANNEL = "ownbot_changes";
export const ROUTINE_OUTCOME_CHANNEL = "ownbot_routine_outcomes";
export const JOB_OUTBOX_CHANNEL = "ownbot_job_outbox";
export const INTERACTIVE_RUN_CHANNEL = "ownbot_interactive_run";
const CHANGE_PAYLOAD_MAX_BYTES = 7_000;

export async function publishChanges(tx: DbTransaction, changes: readonly { userIds: readonly string[]; change: ChangeEvent }[]): Promise<void> {
  const payloads: string[] = [];
  for (const { userIds, change } of changes) {
    const suffix = `],"change":${JSON.stringify(change)}}`;
    const prefix = '{"userIds":[';
    const overhead = Buffer.byteLength(prefix + suffix);
    let size = overhead;
    let recipients: string[] = [];
    for (const id of new Set(userIds)) {
      const encoded = JSON.stringify(id);
      const bytes = Buffer.byteLength(encoded);
      if (recipients.length && size + bytes + 1 > CHANGE_PAYLOAD_MAX_BYTES) {
        payloads.push(prefix + recipients.join(",") + suffix);
        recipients = [];
        size = overhead;
      }
      size += bytes + (recipients.length ? 1 : 0);
      recipients.push(encoded);
    }
    if (recipients.length) payloads.push(prefix + recipients.join(",") + suffix);
  }
  if (payloads.length) {
    await tx.execute(sql`select pg_notify(${CHANGE_CHANNEL}, payload)
      from jsonb_array_elements_text(${JSON.stringify(payloads)}::jsonb) as batch(payload)`);
  }
}

type RunPreviewChannel = "ownbot_ui_previews" | "ownbot_ui_preview_requests";

/** Delivers a preview batch to current listeners without creating event rows. */
export async function notifyRunPreview(db: Db, channel: RunPreviewChannel, payloads: readonly string[]): Promise<void> {
  const values = sql.join(payloads.map((payload) => sql`(${payload}::text)`), sql`, `);
  if (payloads.length > 0) await db.execute(sql`select pg_notify(${channel}, payload) from (values ${values}) as batch(payload)`);
}

export function createDb(connectionString?: string, source?: NodeJS.ProcessEnv): DatabaseHandle {
  const url = connectionString ?? databaseUrl();
  // Explicit DSNs (including migration scratch databases) do not inherit the host LISTEN DSN.
  const { poolMax, checkoutTimeoutMs, realtimeUrl } = readDatabaseSettings(url, source ?? (connectionString === undefined
    ? process.env : {
      DB_POOL_MAX: process.env.DB_POOL_MAX,
      DB_POOL_CHECKOUT_TIMEOUT_MS: process.env.DB_POOL_CHECKOUT_TIMEOUT_MS,
    }));
  const settings = {
    max: poolMax,
    idle_timeout: 20,
    connect_timeout: 10,
    onnotice: () => {},
  };
  const client = postgres(url, settings);
  const realtime = realtimeUrl === url ? client : postgres(realtimeUrl, { ...settings, max: 1 });
  const checkout = createPoolCheckout(poolMax, checkoutTimeoutMs, (counts) => logEvent({ event: "db.pool.saturated", ...counts }));
  const dml = withPoolCheckout(client, checkout);
  instrumentDatabase(dml);
  const db = drizzle(dml, { schema });
  configureProviderTransactions(db, poolMax);
  return {
    db,
    listen: (channel, notify, ready) => realtime.listen(channel, notify, ready),
    async close() {
      checkout.close();
      await Promise.all([client.end({ timeout: 5 }), ...(realtime === client ? [] : [realtime.end({ timeout: 5 })])]);
    },
  };
}

/**
 * Runs `read` in a read-only transaction (any write fails, SQLSTATE 25006) on one snapshot
 * (repeatable read), so reads of different tables agree even while other sessions write.
 */
export function inReadOnlyTransaction<T>(db: Db, read: (tx: DbTransaction) => Promise<T>): Promise<T> {
  return db.transaction(read, { isolationLevel: "repeatable read", accessMode: "read only" });
}

/** The name of the database the connection is really on. */
export async function currentDatabaseName(db: Db | DbTransaction): Promise<string> {
  const [row] = await db.execute<{ name: string }>(sql`select current_database() as name`);
  return row!.name;
}

export async function pingDatabase(db: Db): Promise<void> {
  await db.execute(sql`select 1`);
}

const CONNECT_RETRY_ATTEMPTS = 8;
const TOO_MANY_CONNECTIONS_CODES = new Set(["53300", "P2037"]);

export function isTooManyDatabaseConnections(error: unknown): boolean {
  const seen = new Set<unknown>();
  let current: unknown = error;
  while (current && typeof current === "object" && !seen.has(current)) {
    seen.add(current);
    const code = "code" in current ? (current as { code?: unknown }).code : undefined;
    if (typeof code === "string" && TOO_MANY_CONNECTIONS_CODES.has(code)) return true;
    const message = current instanceof Error ? current.message : String(current);
    if (
      message.includes("too many clients already") ||
      message.includes("Too many database connections opened")
    ) {
      return true;
    }
    current = current instanceof Error ? current.cause : undefined;
  }
  return false;
}

export async function retryOnTooManyConnections<T>(
  operation: () => Promise<T>,
  options: { attempts?: number; sleep?: (ms: number) => Promise<void> } = {},
): Promise<T> {
  const attempts = options.attempts ?? CONNECT_RETRY_ATTEMPTS;
  const sleep =
    options.sleep ?? ((ms: number) => new Promise((resolve) => setTimeout(resolve, ms)));
  for (let attempt = 0; ; attempt += 1) {
    try {
      return await operation();
    } catch (error) {
      if (!isTooManyDatabaseConnections(error) || attempt >= attempts - 1) throw error;
      await sleep(Math.min(5_000, 200 * 2 ** attempt));
    }
  }
}

export { schema };

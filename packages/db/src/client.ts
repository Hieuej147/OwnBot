// Adapted from Rakazo (packages/db/src/client.ts (earlier path)), Apache-2.0. Modified by OwnBot contributors.
import type { ChangeEvent } from "@ownbot/contracts";
import { sql } from "drizzle-orm";
import { drizzle, type PostgresJsDatabase } from "drizzle-orm/postgres-js";
import postgres from "postgres";
import * as schema from "./schema.ts";

export type Db = PostgresJsDatabase<typeof schema>;
export type DbTransaction = Parameters<Parameters<Db["transaction"]>[0]>[0];

export interface DatabaseHandle {
  db: Db;
  listen(channel: "ownbot_events" | "ownbot_stop" | "ownbot_actor_revoked" | "ownbot_steer" | typeof CHANGE_CHANNEL | RunPreviewChannel, notify: (payload: string) => void, ready?: () => void): Promise<{ unlisten(): Promise<void> }>;
  close(): Promise<void>;
}

export const CHANGE_CHANNEL = "ownbot_changes";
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

/**
 * There is deliberately no default URL: a process without DATABASE_URL must fail at startup
 * instead of silently talking to whatever listens on localhost. Tests get theirs from
 * packages/testkit/src/pin-test-env.ts.
 */
export function databaseUrl(): string {
  const url = process.env.DATABASE_URL;
  if (!url) {
    throw new Error("DATABASE_URL is required (see .env.example)");
  }
  return url;
}

export function createDb(connectionString: string = databaseUrl()): DatabaseHandle {
  const client = postgres(connectionString, {
    max: 10,
    idle_timeout: 20,
    connect_timeout: 10,
    onnotice: () => {},
  });
  const db = drizzle(client, { schema });
  return {
    db,
    listen: (channel, notify, ready) => client.listen(channel, notify, ready),
    close: () => client.end({ timeout: 5 }),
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

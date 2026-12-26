import postgres from "postgres";
import { databaseUrl } from "./database-url.ts";

export const readyWorkerCountSql = `select count(*)::int as n from worker_heartbeats
  where ready = true and heartbeat_at > clock_timestamp() - interval '15 seconds'`;

/** The Docker probe opens one connection without loading the application schema. */
export async function workerIsReady(workerId?: string): Promise<boolean> {
  const client = postgres(databaseUrl(), { max: 1, connect_timeout: 10, onnotice: () => {} });
  try {
    const [row] = workerId === undefined
      ? await client.unsafe<{ n: number }[]>(readyWorkerCountSql)
      : await client.unsafe<{ n: number }[]>(readyWorkerCountSql + " and id = $1", [workerId]);
    return row!.n > 0;
  } finally {
    await client.end({ timeout: 5 });
  }
}

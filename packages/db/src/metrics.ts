import { LATENCY_SECONDS_BUCKETS, histogram, metric } from "@ownbot/contracts";
import type postgres from "postgres";

const poolWait = histogram("ownbot_db_pool_wait_seconds", LATENCY_SECONDS_BUCKETS);
const notifyPerCommit = histogram("ownbot_db_notify_per_commit", [0, 1, 2, 4, 8, 16, 32, 64, 128]);
let notifications = 0;

function recordCommit(count: number) {
  notifications += count;
  notifyPerCommit.observe(count);
}

function measureNotifications(client: postgres.ISql, record: (count: number) => void): void {
  const unsafe = client.unsafe;
  client.unsafe = <T extends any[]>(query: string, parameters?: postgres.ParameterOrJSON<never>[], options?: postgres.UnsafeQueryOptions) => {
    const pending = unsafe<T>(query, parameters, options);
    // Batched SELECTs return one row per notification. The outbox trigger fires on inserts
    // and revision changes, with one invocation per affected row.
    const outboxNotify = query.startsWith('insert into "job_outbox" ') ||
      (query.startsWith('update "job_outbox" set ') && query.split(" where ", 1)[0]?.includes('"revision" ='));
    if (/^select pg_notify\(/i.test(query) || outboxNotify) {
      void pending.then(({ count }) => record(count), () => {});
    }
    return pending;
  };
}

type TransactionCallback<T> = (tx: postgres.TransactionSql) => T | Promise<T>;

function measureSavepoints(client: postgres.TransactionSql, record: (count: number) => void): void {
  const savepoint = client.savepoint;
  client.savepoint = async <T>(nameOrCallback: string | TransactionCallback<T>, callback?: TransactionCallback<T>) => {
    let count = 0;
    const run = (nested: postgres.TransactionSql) => {
      measureSavepoints(nested, (sent) => { count += sent; });
      return (typeof nameOrCallback === "string" ? callback! : nameOrCallback)(nested);
    };
    const result = typeof nameOrCallback === "string" ? await savepoint(nameOrCallback, run) : await savepoint(run);
    record(count);
    return result;
  };
  measureNotifications(client, record);
}

export function instrumentDatabase(client: postgres.Sql): void {
  const begin = client.begin;
  client.begin = async <T>(optionsOrCallback: string | TransactionCallback<T>, callback?: TransactionCallback<T>) => {
    let count = 0;
    const started = performance.now();
    const run = (tx: postgres.TransactionSql) => {
      // The driver's public acquisition boundary includes the BEGIN round trip.
      poolWait.observe((performance.now() - started) / 1000);
      measureSavepoints(tx, (sent) => { count += sent; });
      return (typeof optionsOrCallback === "string" ? callback! : optionsOrCallback)(tx);
    };
    const result = typeof optionsOrCallback === "string" ? await begin(optionsOrCallback, run) : await begin(run);
    recordCommit(count);
    return result;
  };
  measureNotifications(client, recordCommit);
}

export function renderDatabaseMetrics(): string {
  return poolWait.render() + notifyPerCommit.render() + metric("ownbot_db_notify_total", "counter", notifications);
}

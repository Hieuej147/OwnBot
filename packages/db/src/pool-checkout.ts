import type postgres from "postgres";

const poolSizes = new WeakMap<object, number>();

/** Remember how many connections a database handle from createDb may hold. */
export function recordPoolSize(db: object, poolMax: number): void {
  poolSizes.set(db, poolMax);
}

/** The pool size createDb recorded for this handle, so callers can leave part of the pool free. */
export function poolSize(db: object): number | undefined {
  return poolSizes.get(db);
}

const SLOW_CHECKOUT_MS = 1_000;
const SATURATION_REPORT_INTERVAL_MS = 10_000;

export class PoolCheckoutTimeoutError extends Error {
  constructor() {
    super("Timed out waiting for a database connection");
    this.name = "PoolCheckoutTimeoutError";
  }
}

type Waiter = {
  since: number;
  timer: ReturnType<typeof setTimeout>;
  resolve: () => void;
  reject: (error: Error) => void;
};

export function createPoolCheckout(max: number, timeoutMs: number, warn: (counts: {
  max: number;
  active: number;
  waiting: number;
}) => void) {
  const waiting = new Set<Waiter>();
  let active = 0;
  let closed = false;
  let lastReport = -Infinity;

  function report() {
    const oldest = waiting.values().next().value;
    if (!oldest) return;
    const now = performance.now();
    if (now - oldest.since < SLOW_CHECKOUT_MS || now - lastReport < SATURATION_REPORT_INTERVAL_MS) return;
    lastReport = now;
    warn({ max, active, waiting: waiting.size });
  }

  const reporter = setInterval(report, SATURATION_REPORT_INTERVAL_MS).unref();

  return {
    async run<T>(operation: () => Promise<T>): Promise<T> {
      if (closed) throw new Error("Database pool is closed");
      if (active < max) {
        active++;
      } else {
        await new Promise<void>((resolve, reject) => {
          const waiter: Waiter = {
            since: performance.now(),
            resolve,
            reject,
            timer: setTimeout(() => {
              report();
              waiting.delete(waiter);
              reject(new PoolCheckoutTimeoutError());
            }, timeoutMs),
          };
          waiting.add(waiter);
        });
      }
      try {
        return await operation();
      } finally {
        report();
        const next = waiting.values().next().value;
        if (next) {
          waiting.delete(next);
          clearTimeout(next.timer);
          next.resolve();
        } else {
          active--;
        }
      }
    },
    close() {
      closed = true;
      clearInterval(reporter);
      for (const waiter of waiting) {
        clearTimeout(waiter.timer);
        waiter.reject(new Error("Database pool is closed"));
      }
      waiting.clear();
    },
  };
}

/** postgres.js bounds socket setup but has no timeout or counters for its queue.
 * Admit Drizzle queries before they reach the driver and hold one slot through COMMIT or ROLLBACK.
 */
export function withPoolCheckout(driver: postgres.Sql, checkout: ReturnType<typeof createPoolCheckout>): postgres.Sql {
  // Keep the driver's internal BEGIN and transaction queries on the original client.
  const client = Object.assign(driver.bind(undefined), driver);
  const unsafe = driver.unsafe;
  client.unsafe = <T extends any[]>(query: string, parameters?: postgres.ParameterOrJSON<never>[], options?: postgres.UnsafeQueryOptions) => {
    const pending = unsafe<T>(query, parameters, options);
    const then = pending.then.bind(pending);
    let result: Promise<postgres.RowList<T>> | undefined;
    // Drizzle awaits the lazy query, optionally after calling .values() on it.
    pending.then = (resolve, reject) => {
      result ??= checkout.run(() => new Promise<postgres.RowList<T>>((done, fail) => { void then(done, fail); }));
      return result.then(resolve, reject);
    };
    return pending;
  };

  type Callback<T> = (tx: postgres.TransactionSql) => T | Promise<T>;
  client.begin = <T>(optionsOrCallback: string | Callback<T>, callback?: Callback<T>) =>
    checkout.run(() => typeof optionsOrCallback === "string"
      ? driver.begin(optionsOrCallback, callback!)
      : driver.begin(optionsOrCallback));
  return client;
}

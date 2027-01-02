/// <reference lib="es2024.promise" />

import { sql } from "drizzle-orm";
import { expect, test } from "vitest";
import { createDb } from "./client.ts";
import { createScratchDatabase } from "./migration-test-db.ts";
import { PoolCheckoutTimeoutError } from "./pool-checkout.ts";
import { withOwnerProviderRefreshLease } from "./repos/owner-provider-access.ts";

test.skipIf(process.env.VERIFY_DATABASE !== "1")("queued queries and transactions time out before reaching Postgres", async () => {
  const scratch = await createScratchDatabase();
  const { db, close } = createDb(scratch.url, { DB_POOL_MAX: "1", DB_POOL_CHECKOUT_TIMEOUT_MS: "50" });
  const entered = Promise.withResolvers<void>();
  const release = Promise.withResolvers<void>();
  const holder = db.transaction(async (tx) => {
    await tx.execute(sql`create table checkout_probe (id int)`);
    entered.resolve();
    await release.promise;
  });
  try {
    await Promise.race([entered.promise, holder]);
    const query = expect(db.execute(sql`insert into checkout_probe values (1)`))
      .rejects.toMatchObject({ cause: expect.any(PoolCheckoutTimeoutError) });
    const transaction = expect(db.transaction(async (tx) => tx.execute(sql`insert into checkout_probe values (2)`)))
      .rejects.toBeInstanceOf(PoolCheckoutTimeoutError);
    await Promise.all([query, transaction]);
    release.resolve();
    await holder;
    expect(await db.execute(sql`select id from checkout_probe`)).toHaveLength(0);
  } finally {
    release.resolve();
    try { await holder; } finally {
      await close();
      await scratch.drop();
    }
  }
});

test.skipIf(process.env.VERIFY_DATABASE !== "1")("a slow provider holds half the pool and leaves a connection for short work", async () => {
  const scratch = await createScratchDatabase();
  const { db, close } = createDb(scratch.url, { DB_POOL_MAX: "2" });
  const entered = Promise.withResolvers<void>();
  const release = Promise.withResolvers<void>();
  const holder = withOwnerProviderRefreshLease(db, "codex", async () => {
    entered.resolve();
    await release.promise;
  });
  const secondEntered = Promise.withResolvers<string>();
  let second: Promise<void> | undefined;
  try {
    await Promise.race([entered.promise, holder]);
    second = withOwnerProviderRefreshLease(db, "claude", async () => { secondEntered.resolve("provider"); });
    const short = db.execute(sql`select 1`).then(() => "query");
    await expect(Promise.race([secondEntered.promise, short])).resolves.toBe("query");
    release.resolve();
    await second;
    await expect(secondEntered.promise).resolves.toBe("provider");
  } finally {
    release.resolve();
    try { await Promise.all([holder, second]); } finally {
      await close();
      await scratch.drop();
    }
  }
});

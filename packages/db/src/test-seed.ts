import { and, asc, eq, isNull, sql } from "drizzle-orm";
import type { Db } from "./client.ts";
import { createBot } from "./repos/bots.ts";
import { ensureDefaultPolicy } from "./repos/policy.ts";
import { bots, type Bot } from "./schema.ts";
import { DEV_USER_EMAIL, DEV_USER_ID } from "./seed.ts";

/**
 * Seed helpers for tests and dev scripts. Not exported from index.ts: the product creates no bot on
 * its own (a person makes the first one), so only tests and scripts import @ownbot/db/test-seed.
 */

export const SEED_BOT_NAME = "Assistant";
export const SEED_BOT_INSTRUCTIONS =
  "You are a helpful assistant in a chat application. Reply concisely in the user's language.";

/** The user's oldest non-archived bot, creating the seed bot when there is none. Not concurrency-safe. */
export async function seedBot(db: Db, input: { userId: string }): Promise<Bot> {
  const [existing] = await db
    .select()
    .from(bots)
    .where(and(eq(bots.userId, input.userId), isNull(bots.archivedAt)))
    .orderBy(asc(bots.createdAt), asc(bots.id))
    .limit(1);
  return existing ?? (await createBot(db, { userId: input.userId, name: SEED_BOT_NAME, instructions: SEED_BOT_INSTRUCTIONS }));
}

export interface SeedDevUserOptions {
  id?: string;
  email?: string;
}

/** A user with a seed bot and the default policy rules; an existing row is left as is. */
export async function seedDevUser(db: Db, options: SeedDevUserOptions = {}): Promise<void> {
  const id = options.id ?? DEV_USER_ID;
  const email = options.email ?? DEV_USER_EMAIL;
  // Name only id and email: upgrade tests seed a database migrated to an older schema, and a
  // Drizzle insert lists every column of the current users table.
  await db.execute(sql`insert into users (id, email) values (${id}, ${email}) on conflict (id) do nothing`);
  await seedBot(db, { userId: id });
  await ensureDefaultPolicy(db, { userId: id });
}

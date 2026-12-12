import { eq, inArray } from "drizzle-orm";
import type { Db } from "../client.ts";
import { users } from "../schema.ts";

export async function deleteUsersByIds(db: Db, userIds: string[]): Promise<number> {
  if (userIds.length === 0) return 0;
  const rows = await db
    .delete(users)
    .where(inArray(users.id, userIds))
    .returning({ id: users.id });
  return rows.length;
}

export async function userExists(db: Db, userId: string): Promise<boolean> {
  const rows = await db.select({ id: users.id }).from(users).where(eq(users.id, userId)).limit(1);
  return rows.length > 0;
}

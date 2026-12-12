import { and, eq, getTableColumns } from "drizzle-orm";
import type { Db, DbTransaction } from "./client.ts";
import { botAccessCondition } from "./repos/host-access.ts";
import { bots, threads, type Thread } from "./schema.ts";

export class IsolationError extends Error {
  constructor(message: string) {
    super(message);
    this.name = "IsolationError";
  }
}

export interface MembershipInput {
  userId: string;
  threadId: string;
  botId?: string;
}

/** The thread without the saved-memory checkpoint, which no membership check needs (up to the 8 KB budget). */
const { memoryDelivered: _memoryDelivered, ...membershipColumns } = getTableColumns(threads);

export async function requireMembership(db: Db | DbTransaction, input: MembershipInput): Promise<Omit<Thread, "memoryDelivered">> {
  const [thread] = await db
    .select(membershipColumns)
    .from(threads)
    .innerJoin(bots, eq(bots.id, threads.botId))
    .where(and(eq(threads.id, input.threadId), eq(threads.userId, input.userId), botAccessCondition(input.userId)))
    .limit(1);

  if (!thread) {
    throw new IsolationError(
      `user ${input.userId} has no access to thread ${input.threadId}`,
    );
  }
  if (input.botId !== undefined && thread.botId !== input.botId) {
    throw new IsolationError(
      `thread ${input.threadId} does not belong to bot ${input.botId}`,
    );
  }
  return thread;
}

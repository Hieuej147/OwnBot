import { IsolationError, type Db, type Thread, createThreadIfAbsent, getThreadById, getThreadForUser, inReadOnlyTransaction } from "@ownbot/db";

/** The thread exists and belongs to the actor, but to another of their bots. */
export class ThreadBotMismatchError extends Error {
  constructor(threadId: string, botId: string) {
    super(`thread ${threadId} does not belong to bot ${botId}`);
    this.name = "ThreadBotMismatchError";
  }
}

/** The thread was archived (deleted from the user's view); it takes no more runs. */
export class ThreadArchivedError extends Error {
  constructor(threadId: string) {
    super(`thread ${threadId} is archived`);
    this.name = "ThreadArchivedError";
  }
}

export interface ResolveThreadInput {
  threadId: string;
  userId: string;
  botId: string;
  /** Whether an unknown thread id is created; when not, null (a resume names an existing thread). */
  create: boolean;
}

/** The actor's thread for this run, undefined when no thread has the id; throws when it may not run here. */
async function existingThreadForRun(db: Db, input: ResolveThreadInput): Promise<Thread | undefined> {
  // Both reads on one snapshot: a thread the actor's other request creates in between is seen by
  // neither, so it is never taken for another user's (the insert then finds it).
  const { existing, ownedByOther } = await inReadOnlyTransaction(db, async (tx) => {
    const own = await getThreadForUser(tx, { threadId: input.threadId, userId: input.userId });
    if (own) return { existing: own, ownedByOther: false };
    return { existing: undefined, ownedByOther: (await getThreadById(tx, { threadId: input.threadId })) !== undefined };
  });
  if (existing) {
    if (existing.botId !== input.botId) {
      throw new ThreadBotMismatchError(input.threadId, input.botId);
    }
    if (existing.archivedAt) throw new ThreadArchivedError(input.threadId);
    return existing;
  }

  if (ownedByOther) {
    throw new IsolationError(
      `user ${input.userId} has no access to thread ${input.threadId}`,
    );
  }
  return undefined;
}

export async function resolveThreadForRun(db: Db, input: ResolveThreadInput): Promise<Thread | null> {
  const existing = await existingThreadForRun(db, input);
  if (existing) return existing;
  if (input.create === false) return null;
  const created = await createThreadIfAbsent(db, { id: input.threadId, userId: input.userId, botId: input.botId });
  if (created) return created;
  // Another request created the thread since it was read: checked again as an existing thread
  // (a second run of the actor then gets thread_busy from beginRun).
  const raced = await existingThreadForRun(db, input);
  if (raced) return raced;
  throw new IsolationError(`user ${input.userId} has no access to thread ${input.threadId}`);
}

import {
  type BotMemory,
  type BotMemoryList,
  BotMemoryListSchema,
  type CreateBotMemoryBody,
  ESSENTIAL_MEMORY_BUDGET_BYTES,
  type UpdateBotMemoryBody,
} from "@ownbot/contracts";
import {
  type BotMemoryRow,
  type BotMemoryWriteResult,
  type Db,
  clearBotMemories,
  createBotMemory,
  deleteBotMemory,
  essentialBytesOf,
  getBotForUser,
  listBotMemories,
  updateBotMemory,
} from "@ownbot/db";

export class BotMemoryError extends Error {
  constructor(readonly code: "not_found" | "bot_archived" | "memory_limit" | "memory_duplicate" | "essential_budget") {
    super(code);
    this.name = "BotMemoryError";
  }
}

function memoryResponse(row: BotMemoryRow): BotMemory {
  return {
    id: row.id, text: row.text, origin: row.origin, inclusion: row.inclusion, userControlled: row.userControlled,
    site: row.site, createdAt: row.createdAt.toISOString(), updatedAt: row.updatedAt.toISOString(),
  };
}

const WRITE_ERRORS = { limit: "memory_limit", duplicate: "memory_duplicate", essential_budget: "essential_budget", not_found: "not_found" } as const;

function saved(result: BotMemoryWriteResult): { memory: BotMemory } {
  if (result.status !== "saved") throw new BotMemoryError(WRITE_ERRORS[result.status]);
  return { memory: memoryResponse(result.memory) };
}

export type BotMemoryService = ReturnType<typeof createBotMemoryService>;

/** The person's view of a bot's memory (the bot's Memory panel). */
export function createBotMemoryService({ db, semanticMemoryEnabled }: { db: Db; semanticMemoryEnabled?: boolean }) {
  async function bot(userId: string, botId: string) {
    const found = await getBotForUser(db, { botId, userId });
    if (!found) throw new BotMemoryError("not_found");
    return found;
  }
  async function writable(userId: string, botId: string): Promise<void> {
    if ((await bot(userId, botId)).archivedAt) throw new BotMemoryError("bot_archived");
  }
  return {
    writable,
    async list(userId: string, botId: string): Promise<BotMemoryList> {
      const { memoryLimit } = await bot(userId, botId);
      const rows = await listBotMemories(db, { userId, botId });
      return BotMemoryListSchema.parse({
        memories: rows.map(memoryResponse), limit: memoryLimit,
        essentialBytes: essentialBytesOf(rows), essentialBudgetBytes: ESSENTIAL_MEMORY_BUDGET_BYTES,
      });
    },
    async create(userId: string, botId: string, body: CreateBotMemoryBody) {
      await writable(userId, botId);
      return saved(await createBotMemory(db, { userId, botId, ...body, semanticMemoryEnabled }));
    },
    async update(userId: string, botId: string, memoryId: string, body: UpdateBotMemoryBody) {
      await writable(userId, botId);
      return saved(await updateBotMemory(db, { userId, botId, memoryId, ...body, semanticMemoryEnabled }));
    },
    async remove(userId: string, botId: string, memoryId: string): Promise<void> {
      await writable(userId, botId);
      if (!(await deleteBotMemory(db, { userId, botId, memoryId, semanticMemoryEnabled }))) throw new BotMemoryError("not_found");
    },
    async clear(userId: string, botId: string): Promise<void> {
      await writable(userId, botId);
      await clearBotMemories(db, { userId, botId, semanticMemoryEnabled });
    },
  };
}

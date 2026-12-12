import type { BotMemoryInclusion } from "@ownbot/contracts";
export { MEMORY_EMBEDDING_MAX_DIMENSION } from "@ownbot/contracts";

export interface SemanticMemoryScope {
  userId: string;
  botId: string;
}

export type SemanticMemoryEntry = SemanticMemoryScope & { memoryId: string };

export interface SemanticMemoryResult {
  memoryId: string;
  text: string;
  inclusion: BotMemoryInclusion;
  score: number;
}

/** Optional semantic index over committed bot memories. The source store owns the text. */
export interface SemanticMemoryProvider {
  recall(request: SemanticMemoryScope & { query: string; limit: number; signal: AbortSignal }): Promise<SemanticMemoryResult[]>;
  /** Refresh the vector from the current committed memory. */
  save(request: SemanticMemoryEntry): Promise<void>;
  /** Remove the vector for a memory removed from the source store. */
  forget(request: SemanticMemoryEntry): Promise<void>;
  /** Remove vectors after a bot's memories are cleared or the bot is archived or deleted. */
  purge(request: SemanticMemoryScope): Promise<void>;
}

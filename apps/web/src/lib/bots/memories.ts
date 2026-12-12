import type { BotMemory } from "@ownbot/contracts";
import { ApiError } from "../../api/client";
export { createBotMemory, deleteBotMemory, listBotMemories, updateBotMemory, type BotMemoryInput } from "../../api/bot-memories";

/** Essential memories first (they go with every turn), then the newest. */
export function sortMemories(memories: readonly BotMemory[]): BotMemory[] {
  return [...memories].sort((a, b) =>
    (a.inclusion === b.inclusion ? 0 : a.inclusion === "essential" ? -1 : 1) || b.updatedAt.localeCompare(a.updatedAt));
}

/** A saved memory takes its place in the list (replacing the old copy). */
export function withMemory(current: readonly BotMemory[], memory: BotMemory): BotMemory[] {
  return sortMemories([...current.filter((entry) => entry.id !== memory.id), memory]);
}

/** Who the memory came from, as the panel says it. */
export function memoryOriginText(memory: BotMemory): string {
  if (memory.origin === "manual") return "Added by you";
  const source = memory.origin === "review" ? "Saved by a memory review" : "Saved by the bot";
  return memory.userControlled ? `${source}, changed by you` : source;
}

/** What a refused memory change means for the person. */
export function memoryErrorText(error: unknown, limit: number): string {
  const code = error instanceof ApiError ? (error.body as { error?: string } | null)?.error : undefined;
  switch (code) {
    case "memory_limit": return `This bot keeps at most ${limit} memories. Delete one or raise the limit.`;
    case "memory_duplicate": return "This bot already remembers that.";
    case "essential_budget": return "Essential memories are full. Make this one searchable, or shorten or remove another.";
    case "bot_archived": return "This bot is archived, so its memories cannot change.";
    case "not_found": return "That memory no longer exists. Reload the list.";
  }
  if (error instanceof ApiError && error.status === 400) return "Enter the fact (up to 500 characters) and, for a website, a host like example.com.";
  return "Could not save the memory. Try again.";
}

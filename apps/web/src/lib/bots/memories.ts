import { memoryProblem } from "@ownbot/client-core";
import { ApiError } from "../../api/client";
export { memoryOriginText, sortMemories, withMemory } from "@ownbot/client-core";
export { createBotMemory, deleteBotMemory, listBotMemories, updateBotMemory, type BotMemoryInput } from "../../api/bot-memories";

export function memoryErrorText(error: unknown, limit: number): string {
  return error instanceof ApiError ? memoryProblem(error.status, (error.body as { error?: string } | null)?.error, limit) : memoryProblem(undefined, undefined, limit);
}

import {
  type BotMemory,
  type BotMemoryList,
  BotMemoryListSchema,
  BotMemoryResponseSchema,
  type BotMemoryInclusion,
} from "@ownbot/contracts";
import { apiJson, apiNoContent } from "./client";

/** What the person writes in the Memory panel; the server normalizes the site. */
export interface BotMemoryInput { text?: string; inclusion?: BotMemoryInclusion; site?: string | null }

const memoriesPath = (botId: string) => `/api/bots/${encodeURIComponent(botId)}/memories`;
const memoryPath = (botId: string, memoryId: string) => `${memoriesPath(botId)}/${encodeURIComponent(memoryId)}`;

export async function listBotMemories(botId: string): Promise<BotMemoryList> {
  return BotMemoryListSchema.parse(await apiJson<unknown>(memoriesPath(botId)));
}

export async function createBotMemory(botId: string, input: BotMemoryInput & { text: string }): Promise<BotMemory> {
  return BotMemoryResponseSchema.parse(await apiJson<unknown>(memoriesPath(botId), {
    method: "POST", headers: { "content-type": "application/json" }, body: JSON.stringify(input),
  })).memory;
}

export async function updateBotMemory(botId: string, memoryId: string, input: BotMemoryInput): Promise<BotMemory> {
  return BotMemoryResponseSchema.parse(await apiJson<unknown>(memoryPath(botId, memoryId), {
    method: "PATCH", headers: { "content-type": "application/json" }, body: JSON.stringify(input),
  })).memory;
}

export async function deleteBotMemory(botId: string, memoryId: string): Promise<void> {
  await apiNoContent(memoryPath(botId, memoryId), { method: "DELETE" });
}

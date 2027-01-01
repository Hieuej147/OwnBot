import type { AvatarConfig, BusyMessageMode, MemoryReviewInterval, ThinkingLevel } from "@ownbot/contracts";
import { BotResponseSchema, BotsResponseSchema, RemoteAgentTestResultSchema, type BotOverview, type BotRecord as ContractBotRecord, type CreateBotBody, type RemoteAgentTestBody, type RemoteAgentTestResult, type UpdateBotBody } from "@ownbot/contracts";
type AppearancePatch = Pick<UpdateBotBody, "color" | "avatar">;
import { apiJson, apiNoContent } from "./client";

/**
 * What runs a bot's turns: a provider CLI, or an external AG-UI agent at a URL the server checks.
 * A remote agent's key is one of the owner's secrets (secretId), sent on secretHeader.
 */
export type BotRuntime = ContractBotRecord["runtime"];

/** A bot as the create and update routes return it. */
export interface BotRecord {
  id: string;
  accessLevel?: ContractBotRecord["accessLevel"];
  workspaceOwned?: ContractBotRecord["workspaceOwned"];
  memberPrivate?: boolean;
  memberEdited?: boolean;
  name: string;
  /** Shown with the name, and part of a remote agent's role. */
  title?: string;
  description: string;
  instructions: string;
  /** #rrggbb; the colour of the bot's avatar. */
  color: string;
  /** Stored avatar parts; null → derived from the bot id (resolveAvatar from @ownbot/contracts). */
  avatar: AvatarConfig | null;
  modelId: string | null;
  thinkingLevel?: ThinkingLevel | null;
  reasoningDisplay?: "on" | "off";
  richUi?: ContractBotRecord["richUi"];
  remoteFilesInPages?: boolean;
  busyMessageMode?: BusyMessageMode | null;
  voice?: string | null;
  runtime: BotRuntime;
  /** Pinned bots also show as an avatar row at the top of the inbox on mobile. */
  pinned: boolean;
  position?: number;
  /** How many memories the bot keeps. */
  memoryLimit?: number;
  memoryReviewInterval?: MemoryReviewInterval;
  createdAt?: string;
  updatedAt?: string;
}

/** A bot in the list, with its latest chat preview and activity. */
export type Bot = BotRecord & Pick<BotOverview,
  "lastActivityAt" | "lastMessagePreview" | "pendingApprovals" | "pendingApprovalsExpireAt" | "unreadChats" | "activity">;

export interface BotInput {
  voice?: string | null;
  title?: string;
  thinkingLevel?: ThinkingLevel | null;
  reasoningDisplay?: "on" | "off";
  richUi?: ContractBotRecord["richUi"];
  remoteFilesInPages?: boolean;
  /** null follows the host default (steer). */
  busyMessageMode?: BusyMessageMode | null;
  name: string;
  description: string;
  instructions: string;
  /** null → the provider's default model. Unused by an external agent, which picks its own. */
  modelId: string | null;
  runtime: BotRuntime;
  /** How many memories the bot keeps (16–200). */
  memoryLimit?: number;
  memoryReviewInterval?: MemoryReviewInterval;
}

// Mirrors the server limits (apps/server/src/routes/bots.ts); the server stays the authority.
export const BOT_NAME_MAX_LENGTH = 100;
export const BOT_DESCRIPTION_MAX_LENGTH = 1_000;
export const BOT_INSTRUCTIONS_MAX_LENGTH = 20_000;

function jsonInit(method: string, body: object): RequestInit {
  return {
    method,
    headers: { "content-type": "application/json" },
    body: JSON.stringify(body),
  };
}

/** Non-archived bots, default bot first. */
export async function listBots(): Promise<Bot[]> {
  return BotsResponseSchema.parse(await apiJson<unknown>("/api/bots")).bots;
}

/** A new bot also carries its look (a random seed's colour and avatar). */
/** welcome: the bot greets the person in its first chat (a setup turn the person does not see). */
export type NewBotInput = BotInput & Required<AppearancePatch> & Pick<CreateBotBody, "welcome" | "skillIds">;

export async function createBot(input: NewBotInput): Promise<BotRecord> {
  return BotResponseSchema.parse(await apiJson<unknown>("/api/bots", jsonInit("POST", input))).bot;
}

/** Only the fields a form changed: the server keeps every field a PATCH leaves out. */
export type BotPatch = Partial<BotInput>;

export async function updateBot(id: string, patch: BotPatch): Promise<BotRecord> {
  return BotResponseSchema.parse(await apiJson<unknown>(`/api/bots/${id}`, jsonInit("PATCH", patch))).bot;
}

/** Changes the look of a bot: its colour, its avatar, or both in one request (one UPDATE on the server). */
export async function updateBotAppearance(id: string, patch: AppearancePatch): Promise<BotRecord> {
  return BotResponseSchema.parse(await apiJson<unknown>(`/api/bots/${id}`, jsonInit("PATCH", patch))).bot;
}

export async function liftBotRestriction(id: string, updatedAt: string): Promise<BotRecord> {
  return BotResponseSchema.parse(await apiJson<unknown>(`/api/bots/${encodeURIComponent(id)}/lift-restriction`, {
    method: "POST", headers: { "content-type": "application/json" }, body: JSON.stringify({ updatedAt }),
  })).bot;
}

export async function updateBotRoster(id: string, patch: Pick<UpdateBotBody, "pinned" | "position">): Promise<BotRecord> {
  return BotResponseSchema.parse(await apiJson<unknown>(`/api/bots/${encodeURIComponent(id)}`, jsonInit("PATCH", patch))).bot;
}

/** Archiving keeps the bot's history; the server refuses archiving the default bot. */
export async function archiveBot(id: string): Promise<void> {
  await apiNoContent(`/api/bots/${encodeURIComponent(id)}`, { method: "DELETE" });
}

/** The bot form's connection test: one POST to the agent, the first event types back. */
export async function testRemoteAgent(body: RemoteAgentTestBody): Promise<RemoteAgentTestResult> {
  return RemoteAgentTestResultSchema.parse(await apiJson<unknown>("/api/remote-agents/test", jsonInit("POST", body)));
}

import { taskContinue, taskCreate, taskUpdate } from "./builtin/tasks.ts";
import type { SecretStore } from "@ownbot/adapter-kit";
import type { ComposioClient, ComposioSettings, GuardedFetch, McpSettings, MemoryEmbedder } from "@ownbot/adapters";
import type { Db } from "@ownbot/db";
import type { SandboxLifecycle } from "../sandbox/lifecycle.ts";
import type { ScheduleService } from "../services/schedules.ts";
import type { AttachmentStorage } from "../services/attachment-delivery.ts";
import type { WebsiteLoginStore } from "../services/website-logins.ts";
import { interruptAgent, listAgents, createSendBotMessage } from "./builtin/bot-messaging.ts";
import { askUser } from "./builtin/ask-user.ts";
import { askUi } from "./builtin/ask-ui.ts";
import { createVaultTools } from "./builtin/vault.ts";
import { forgetMemory, remember, searchMemories } from "./builtin/memory.ts";
import { historyRead, historySearch } from "./builtin/history.ts";
import { createRecallMemoryTool } from "./builtin/recall-memory.ts";
import { createSemanticMemoryProvider } from "../services/semantic-memory.ts";
import { messagingForgetMemory, messagingRemember } from "./builtin/messaging-memories.ts";
import { createSkillWriteTools, listSkills, readSkill, readSkillFile } from "./builtin/skills.ts";
import { channelAddMember, channelForgetMemory, channelRemember, channelRemoveMember, channelSetInstructions, createChannelTool, updateChannelTool } from "./builtin/channel-settings.ts";
import { channelCreateRoutine, channelDeleteRoutine, channelListRoutines, channelUpdateRoutine } from "./builtin/channel-routines.ts";
import { createChannelAssign, channelCancel, createChannelFetchFile, channelHistory, createChannelReply, createChannelResult, createChannelTransfer, listChannels, createSendToChannel } from "./builtin/channel.ts";
import { createAttachFiles } from "./builtin/message-attachments.ts";
import { createSandboxTools } from "./builtin/sandbox.ts";
import { createUserComputerTools } from "./builtin/user-computer.ts";
import { createDesktopTools } from "./builtin/desktop.ts";
import { createScheduleTools } from "./builtin/schedule.ts";
import { reportRoutineOutcome } from "./builtin/routine-outcome.ts";
import { awaitEvent, closeWait, listWaits } from "./builtin/waits.ts";
import { renameCurrentThread } from "./builtin/thread.ts";
import { getCurrentTime } from "./builtin/time.ts";
import { readToolResult } from "./builtin/tool-results.ts";
import { createComposioTools } from "./connectors/composio.ts";
import { createMcpTools } from "./connectors/mcp.ts";
import { combineConnectorTools, type ConnectorTools } from "./connectors/source.ts";
import type { ToolRegistry } from "./types.ts";

/**
 * The server's tools. Only tools/governed.ts imports this module
 * (architecture test): a tool runs only through the gateway, with the permit it hands out.
 * The tools themselves live in builtin/, catalog.ts and connectors/, which nothing outside tools/
 * imports; this module puts the built-in ones together and hands governed.ts what it re-exports.
 */

export { type ComposioOperation, createComposioToolListing, logComposioFailure } from "./connectors/composio.ts";
export { type McpConnectionTest, createMcpConnectionTest } from "./connectors/mcp.ts";
export type { ConnectorTools } from "./connectors/source.ts";
export { htmlRender, uiClose, uiShow, uiUpdate } from "./builtin/ui-show.ts";
export { type RegisteredTool, ToolCallError, type ToolCallContext, ToolRefusedError, type ToolRegistry } from "./types.ts";

/**
 * The built-in tools; with `schedules`, the schedule tools on that service (the app passes its own);
 * with `sandbox` (SANDBOX_PROVIDER is not "none"), the sandbox tools on the bots' computers.
 */
export function createToolRegistry({ schedules, sandbox, websiteLogins, secretsKey, vaultFetch, attachments, semanticMemory }: {
  schedules?: ScheduleService;
  sandbox?: SandboxLifecycle;
  websiteLogins?: WebsiteLoginStore;
  secretsKey?: string | undefined;
  vaultFetch?: GuardedFetch | undefined;
  attachments?: AttachmentStorage;
  semanticMemory?: { db: Db; embedder: MemoryEmbedder };
} = {}): ToolRegistry {
  return Object.freeze([
    getCurrentTime,
    readToolResult,
    reportRoutineOutcome,
    taskCreate, taskUpdate, taskContinue,
    askUser,
    askUi,
    ...(secretsKey ? createVaultTools(secretsKey, vaultFetch) : []),
    renameCurrentThread,
    remember,
    forgetMemory,
    searchMemories,
    ...(semanticMemory ? [createRecallMemoryTool(createSemanticMemoryProvider(semanticMemory.db, semanticMemory.embedder), semanticMemory.embedder.host)] : []),
    historySearch,
    historyRead,
    listSkills,
    readSkill,
    readSkillFile,
    ...createSkillWriteTools(sandbox),
    ...createUserComputerTools(attachments),
    messagingRemember,
    messagingForgetMemory,
    listAgents,
    createSendBotMessage(attachments),
    interruptAgent,
    channelHistory,
    ...(attachments ? [createChannelFetchFile(attachments)] : []),
    createChannelAssign(attachments),
    createChannelResult(attachments),
    createChannelReply(attachments),
    createChannelTransfer(attachments),
    channelCancel,
    channelRemember,
    channelForgetMemory,
    channelAddMember,
    channelRemoveMember,
    channelSetInstructions,
    channelListRoutines,
    channelCreateRoutine,
    channelUpdateRoutine,
    channelDeleteRoutine,
    createChannelTool,
    updateChannelTool,
    listChannels,
    createSendToChannel(attachments),
    ...(attachments?.store && attachments.sandbox ? [createAttachFiles(attachments)] : []),
    ...(schedules ? [...createScheduleTools(schedules), awaitEvent, listWaits, closeWait] : []),
    ...(sandbox ? createSandboxTools(sandbox) : []),
    ...((sandbox?.providerKind === "docker" || sandbox?.providerKind === "kubernetes") ? createDesktopTools(sandbox, websiteLogins, attachments?.memberMaxBytes) : []),
  ]);
}

/** The API recognizes the same tool definitions the worker runs. Each process owns its caches. */
export function createToolSources(options: {
  db: Db;
  secrets: SecretStore;
  mcp: McpSettings;
  loadMemberCredential: NonNullable<Parameters<typeof createMcpTools>[0]["loadMemberCredential"]>;
  schedules: ScheduleService;
  memoryEmbedder?: MemoryEmbedder;
  sandbox?: SandboxLifecycle;
  attachments?: AttachmentStorage;
  websiteLogins?: WebsiteLoginStore;
  secretsKey?: string | undefined;
  vaultFetch?: GuardedFetch | undefined;
  composio?: { settings: ComposioSettings; client: ComposioClient };
  toolRegistry?: ToolRegistry;
}): { toolRegistry: ToolRegistry; connectorTools: ConnectorTools; restrictedConnectorTools: ConnectorTools } {
  const { db, secrets, mcp, schedules, sandbox, composio, memoryEmbedder } = options;
  const semanticMemory = memoryEmbedder ? { db, embedder: memoryEmbedder } : undefined;
  const registry = options.toolRegistry ?? createToolRegistry({ schedules, sandbox, websiteLogins: options.websiteLogins, secretsKey: options.secretsKey, vaultFetch: options.vaultFetch, attachments: options.attachments, semanticMemory });
  const mcpTools = createMcpTools({ db, settings: mcp, secrets, loadMemberCredential: options.loadMemberCredential });
  const connectorTools = combineConnectorTools([
    { id: "mcp", tools: mcpTools },
    ...(composio ? [{ id: "composio", tools: createComposioTools({ db, ...composio }) }] : []),
  ]);
  const restrictedConnectorTools = combineConnectorTools([
    { id: "mcp", tools: (scope) => mcpTools({ ...scope, restricted: true }) },
  ]);
  return { toolRegistry: registry, connectorTools, restrictedConnectorTools };
}

export const toolRegistry: ToolRegistry = createToolRegistry();

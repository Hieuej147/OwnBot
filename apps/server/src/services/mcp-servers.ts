import { McpServerSchema } from "@ownbot/contracts";
import type {
  BotMcpGrant,
  BotMcpGrantBody,
  ConnectMcpCredentialBody,
  CreateMcpServerBody,
  McpCredentialStatus,
  McpServer,
  McpServerTest,
  UpdateMcpServerBody,
} from "@ownbot/contracts";
import { type McpSettings, checkMcpEndpoint } from "@ownbot/adapters";
import {
  type BotMcpServerRow,
  type Db,
  type McpServerRow,
  auditMcpConnectionTest,
  createMcpServer,
  deleteBotMcpGrant,
  deleteMcpServer,
  getAccessibleBot,
  disconnectMcpCredential,
  getMcpConnectionTestServer,
  getMcpCredentialStatus,
  getMcpServerForUser,
  listMcpCredentialStatuses,
  listBotMcpGrants,
  listMcpServers,
  putBotMcpGrant,
  updateMcpServer,
} from "@ownbot/db";
import type { McpMemberCredentialStore } from "@ownbot/runner/services/mcp-member-credentials.ts";
import type { McpConnectionTest } from "@ownbot/runner/tools/governed.ts";

export type McpServerErrorCode = "not_found" | "invalid_endpoint_url" | "mcp_server_limit" | "mcp_slug_taken" | "bot_archived";

/** A refusal of the MCP server API; http/errors answers it. not_found covers another user's ids too. */
export class McpServerError extends Error {
  constructor(
    readonly code: McpServerErrorCode,
    readonly details: Record<string, unknown> = {},
  ) {
    super(code);
    this.name = "McpServerError";
  }
}

const serverResponse = (row: McpServerRow, actorId: string, publicMetadata = false): McpServer => McpServerSchema.parse({
  id: row.id,
  slug: row.slug,
  name: row.name,
  transport: row.transport,
  endpoint: publicMetadata ? "" : row.endpoint,
  enabled: row.enabled,
  revision: row.revision,
  secretId: publicMetadata ? null : row.secretId,
  secretHeader: publicMetadata ? null : row.secretHeader,
  ...(!publicMetadata && {
    memberCredentialHeader: row.memberCredentialHeader,
    shareOwnerCredential: row.shareOwnerCredential,
    hasOwnConfiguredSecret: row.userId === actorId && row.secretId !== null,
  }),
  createdAt: row.createdAt.toISOString(),
  updatedAt: row.updatedAt.toISOString(),
});

const grantResponse = (row: BotMcpServerRow): BotMcpGrant => ({
  serverId: row.serverId,
  allowAllTools: row.allowAllTools,
  allowedTools: row.allowedTools,
  createdAt: row.createdAt.toISOString(),
  updatedAt: row.updatedAt.toISOString(),
});

export interface McpServerServiceDeps {
  db: Db;
  settings: Pick<McpSettings, "origins" | "privateOrigins">;
  testConnection: McpConnectionTest;
  memberCredentials: Pick<McpMemberCredentialStore, "connect">;
}

export type McpServerService = ReturnType<typeof createMcpServerService>;

/** Manages a user's MCP servers and bot grants. Unknown and out-of-scope IDs return not_found. */
export function createMcpServerService({ db, settings, testConnection, memberCredentials }: McpServerServiceDeps) {
  const normalizedEndpoint = (raw: string): string => {
    const verdict = checkMcpEndpoint(raw, settings);
    if (!verdict.ok) throw new McpServerError("invalid_endpoint_url", { reason: verdict.reason });
    return verdict.url;
  };

  const requireBot = async (userId: string, botId: string) => {
    const bot = await getAccessibleBot(db, { botId, userId });
    if (!bot) throw new McpServerError("not_found");
    return bot;
  };

  return {
    async list(userId: string, publicMetadata = false): Promise<McpServer[]> {
      return (await listMcpServers(db, { userId })).map((row) => serverResponse(row, userId, publicMetadata));
    },

    async get(userId: string, serverId: string, publicMetadata: boolean): Promise<McpServer> {
      const row = await getMcpServerForUser(db, { userId, serverId });
      if (!row) throw new McpServerError("not_found");
      return serverResponse(row, userId, publicMetadata);
    },

    listCredentials(userId: string): Promise<McpCredentialStatus[]> {
      return listMcpCredentialStatuses(db, userId);
    },

    async credentialStatus(userId: string, serverId: string): Promise<McpCredentialStatus> {
      const status = await getMcpCredentialStatus(db, { userId, serverId });
      if (!status) throw new McpServerError("not_found");
      return status;
    },

    async connectCredential(userId: string, serverId: string, { value, serverRevision }: ConnectMcpCredentialBody): Promise<void> {
      const scope = { userId, serverId };
      const status = await getMcpCredentialStatus(db, scope);
      if (status?.serverRevision !== serverRevision || !await memberCredentials.connect(scope, serverRevision, value)) {
        throw new McpServerError("not_found");
      }
    },

    async disconnectCredential(userId: string, serverId: string): Promise<void> {
      if (!await disconnectMcpCredential(db, { userId, serverId })) throw new McpServerError("not_found");
    },

    async create(userId: string, body: CreateMcpServerBody): Promise<McpServer> {
      const result = await createMcpServer(db, {
        userId,
        slug: body.slug,
        name: body.name,
        transport: body.transport,
        endpoint: normalizedEndpoint(body.endpoint),
        enabled: body.enabled ?? true,
        secretId: body.secretId ?? null,
        secretHeader: body.secretHeader ?? null,
        memberCredentialHeader: body.memberCredentialHeader ?? null,
      });
      // Another user's secret answers like one that does not exist.
      if (result.status === "secret_not_found") throw new McpServerError("not_found");
      if (result.status !== "created") {
        throw new McpServerError(result.status === "limit" ? "mcp_server_limit" : "mcp_slug_taken");
      }
      return serverResponse(result.server, userId);
    },

    async update(userId: string, serverId: string, body: UpdateMcpServerBody): Promise<McpServer> {
      const current = await getMcpServerForUser(db, { userId, serverId });
      if (!current) throw new McpServerError("not_found");
      const fields = body.endpoint === undefined ? body : { ...body, endpoint: normalizedEndpoint(body.endpoint) };
      const updated = await updateMcpServer(db, { actorId: userId, userId: current.userId, serverId, fields });
      if (!updated) throw new McpServerError("not_found");
      return serverResponse(updated, userId);
    },

    async remove(userId: string, serverId: string): Promise<void> {
      const current = await getMcpServerForUser(db, { userId, serverId });
      if (!current || !await deleteMcpServer(db, { userId: current.userId, serverId })) throw new McpServerError("not_found");
    },

    /** Also for a disabled server: its owner tests it before turning it on. */
    async test(userId: string, serverId: string, signal: AbortSignal): Promise<McpServerTest> {
      const server = await getMcpConnectionTestServer(db, { userId, serverId });
      if (!server) throw new McpServerError("not_found");
      let secretUsed = false;
      let outcome: string | undefined;
      try {
        const result = server.configured
          ? await testConnection({ userId, signal, onSecretSent: () => { secretUsed = true; } }, server.configured)
          : { failure: "secret_unavailable", tools: [], dropped: [] };
        outcome = result.failure ?? "ok";
        return result;
      } finally {
        // Outside the policy (it is the owner's request, not a tool call), but never unrecorded.
        await auditMcpConnectionTest(db, { userId, serverId, secretUsed, outcome: outcome ?? (signal.aborted ? "aborted" : "error") });
      }
    },

    async listGrants(userId: string, botId: string, limited = false): Promise<BotMcpGrant[]> {
      const bot = await requireBot(userId, botId);
      const grants = await listBotMcpGrants(db, { userId: bot.userId, botId, visibleTo: limited ? userId : undefined });
      return grants.map(grantResponse);
    },

    async putGrant(userId: string, botId: string, serverId: string, body: BotMcpGrantBody): Promise<BotMcpGrant> {
      const bot = await requireBot(userId, botId);
      const result = await putBotMcpGrant(db, { actorId: userId, userId: bot.userId, botId, serverId, ...body });
      if (result.status === "bot_archived") throw new McpServerError("bot_archived");
      if (result.status === "slug_taken") throw new McpServerError("mcp_slug_taken");
      if (result.status !== "ok") throw new McpServerError("not_found");
      return grantResponse(result.grant);
    },

    async removeGrant(userId: string, botId: string, serverId: string): Promise<void> {
      const bot = await requireBot(userId, botId);
      if (!(await deleteBotMcpGrant(db, { userId: bot.userId, botId, serverId }))) throw new McpServerError("not_found");
    },
  };
}

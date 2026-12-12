import { McpServersResponseSchema, McpServerResponseSchema, BotMcpGrantsResponseSchema, BotMcpGrantResponseSchema } from "@ownbot/contracts";
import {
  type BotMcpGrant,
  type BotMcpGrantBody,
  type CreateMcpServerBody,
  type McpServer,
  type McpCredentialStatus,
  type ConnectMcpCredentialBody,
  McpCredentialsResponseSchema,
  type McpServerTest,
  McpServerTestSchema,
  type UpdateMcpServerBody,
} from "@ownbot/contracts";
import { apiJson, apiNoContent } from "./client";

const json = (method: string, body: object): RequestInit => ({
  method,
  headers: { "content-type": "application/json" },
  body: JSON.stringify(body),
});
const serverPath = (id: string) => `/api/mcp-servers/${encodeURIComponent(id)}`;
const grantsPath = (botId: string) => `/api/bots/${encodeURIComponent(botId)}/mcp-servers`;

export async function listMcpServers(): Promise<McpServer[]> {
  return McpServersResponseSchema.parse(await apiJson<unknown>("/api/mcp-servers")).servers;
}

export async function listMcpCredentials(): Promise<McpCredentialStatus[]> {
  return McpCredentialsResponseSchema.parse(await apiJson<unknown>("/api/mcp-servers/credentials")).connections;
}

export async function connectMcpCredential(id: string, body: ConnectMcpCredentialBody): Promise<void> {
  await apiNoContent(`${serverPath(id)}/credential`, json("PUT", body));
}

export async function disconnectMcpCredential(id: string): Promise<void> {
  await apiNoContent(`${serverPath(id)}/credential`, { method: "DELETE" });
}

export async function createMcpServer(body: CreateMcpServerBody): Promise<McpServer> {
  return McpServerResponseSchema.parse(await apiJson<unknown>("/api/mcp-servers", json("POST", body))).server;
}

export async function updateMcpServer(id: string, body: UpdateMcpServerBody): Promise<McpServer> {
  return McpServerResponseSchema.parse(await apiJson<unknown>(serverPath(id), json("PATCH", body))).server;
}

export async function deleteMcpServer(id: string): Promise<void> {
  await apiNoContent(serverPath(id), { method: "DELETE" });
}

/** Lists the server now; a server that does not answer comes back as `failure`, not as an error. */
export async function testMcpServer(id: string): Promise<McpServerTest> {
  return McpServerTestSchema.parse(await apiJson<unknown>(`${serverPath(id)}/test`, { method: "POST" }));
}

export async function listBotMcpGrants(botId: string): Promise<BotMcpGrant[]> {
  return BotMcpGrantsResponseSchema.parse(await apiJson<unknown>(grantsPath(botId))).grants;
}

export async function putBotMcpGrant(botId: string, serverId: string, body: BotMcpGrantBody): Promise<BotMcpGrant> {
  const path = `${grantsPath(botId)}/${encodeURIComponent(serverId)}`;
  return BotMcpGrantResponseSchema.parse(await apiJson<unknown>(path, json("PUT", body))).grant;
}

export async function removeBotMcpGrant(botId: string, serverId: string): Promise<void> {
  await apiNoContent(`${grantsPath(botId)}/${encodeURIComponent(serverId)}`, { method: "DELETE" });
}

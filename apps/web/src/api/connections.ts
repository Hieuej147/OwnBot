import { BotConnectionCatalogSchema, BotConnectionGrantsResponseSchema, BotConnectionGrantResponseSchema, ConnectBeginSchema, ConnectCheckSchema, ConnectionCatalogSchema, ConnectionToolsSchema, ConnectionsConfigSchema, ConnectionsResponseSchema, type BeginConnectBody, type BotConnectionGrantBody } from "@ownbot/contracts";
import { apiJson, apiNoContent } from "./client";

const json = (method: string, body: object): RequestInit => ({ method, headers: { "content-type": "application/json" }, body: JSON.stringify(body) });
const connection = (id: string) => `/api/connections/${encodeURIComponent(id)}`;
const grants = (botId: string) => `/api/bots/${encodeURIComponent(botId)}/connection-grants`;

/** Whether any managed connector (Composio, …) is on. */
export const connectionsConfig = async () => ConnectionsConfigSchema.parse(await apiJson("/api/config"));
export const listConnections = async () => ConnectionsResponseSchema.parse(await apiJson("/api/connections"));
/** The allowed apps with the connector's name and logo (logos load from the connector's CDN). */
export const connectionCatalog = async () => ConnectionCatalogSchema.parse(await apiJson("/api/connections/catalog")).apps;
export const botConnectionCatalog = async (botId: string, signal: AbortSignal) =>
  BotConnectionCatalogSchema.parse(await apiJson(`/api/connections/catalog?botId=${encodeURIComponent(botId)}`, { signal })).apps;
export const beginConnect = async (body: BeginConnectBody) => ConnectBeginSchema.parse(await apiJson("/api/connections/connect", json("POST", body)));
/** Reconcile mode: links the one account the connector made since Connect, if there is exactly one. */
export const checkConnect = async (body: BeginConnectBody) => ConnectCheckSchema.parse(await apiJson("/api/connections/connect/check", json("POST", body)));
export const revokeConnection = (id: string) => apiNoContent(connection(id), { method: "DELETE" });
export const connectionTools = async (id: string) => ConnectionToolsSchema.parse(await apiJson(`${connection(id)}/tools`));
export const connectionGrants = async (botId: string) => BotConnectionGrantsResponseSchema.parse(await apiJson<unknown>(grants(botId))).grants;
export const putConnectionGrant = async (botId: string, id: string, body: BotConnectionGrantBody) => BotConnectionGrantResponseSchema.parse(await apiJson(`${grants(botId)}/${encodeURIComponent(id)}`, json("PUT", body)));
export const removeConnectionGrant = (botId: string, id: string) => apiNoContent(`${grants(botId)}/${encodeURIComponent(id)}`, { method: "DELETE" });

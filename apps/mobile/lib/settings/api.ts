import {
  BotConnectionGrantsResponseSchema, BotConnectionGrantResponseSchema, BotMemoryListSchema, BotMemoryResponseSchema, BotSkillListSchema, ConnectBeginSchema,
  ConnectCheckSchema, ConnectionCatalogSchema, ConnectionsConfigSchema, ConnectionsResponseSchema, HostInviteCreatedSchema, HostInvitesResponseSchema,
  MemberWebAccessSettingSchema, MemberWebVisitsSchema, PeopleResponseSchema, PersonalProviderFlowSchema, ProviderNativeToolPreferenceSchema, ProviderSettingSchema, ProviderSettingsSchema, type ProviderNativeToolMode, SkillListSchema, VaultResponseSchema, WorkspaceProvidersSchema,
  type OwnerGatewayProvider, type OwnerProviderGrantBody, type BeginConnectBody, type BotMemoryInclusion, type PersonalProviderAnswer, type ProviderCommand, type ProviderId, type SetBotSkill, type UserRole, type VaultApiKeyUpdate,
  AuthEventsResponseSchema, GatewaySignInFlowSchema, type GatewaySignInFlow, HostAccessResponseSchema, HostMemberProvidersSchema, HostSessionsResponseSchema, McpServersResponseSchema,
  type BotAccessLevel, type ModelGatewayProvider, type SharedProviderQuota,
} from "@ownbot/contracts";
import type { HostRequest } from "../api/host";
import { HostResponseError, hostEmpty, hostJson, jsonInit } from "../api/json";
import { sealGatewayAnswer } from "./gateway-answer";

const id = encodeURIComponent;
const bot = (botId: string) => `/api/bots/${id(botId)}`;
const remove = { method: "DELETE" } as const;

export const listWorkspaceProviders = (request: HostRequest, signal: AbortSignal) => hostJson(request, "/api/me/providers", WorkspaceProvidersSchema, { signal });
export const listProviderSettings = (request: HostRequest, signal: AbortSignal) => hostJson(request, "/api/provider-settings", ProviderSettingsSchema, { signal });
export const commandProvider = (request: HostRequest, provider: ProviderId, command: ProviderCommand) =>
  hostJson(request, `/api/provider-settings/${provider}`, ProviderSettingSchema, jsonInit("POST", command));

export const setProviderNativeTools = (request: HostRequest, provider: ProviderId, nativeTools: ProviderNativeToolMode) =>
  hostJson(request, `/api/provider-settings/${provider}/native-tools`, ProviderNativeToolPreferenceSchema, jsonInit("PATCH", { nativeTools }));

const person = (personId: string) => `/api/admin/people/${id(personId)}`;
/** The owner also reads each member's Team key use and limits. */
export const listPeople = async (request: HostRequest, signal: AbortSignal) => (await hostJson(request, "/api/admin/people?teamQuotas=1", PeopleResponseSchema, { signal })).people;
export const listSignInActivity = async (request: HostRequest, signal: AbortSignal) =>
  (await hostJson(request, "/api/admin/sign-in-activity?limit=50", AuthEventsResponseSchema, { signal })).events;
export const getPersonAccess = (request: HostRequest, personId: string, signal: AbortSignal) =>
  hostJson(request, `${person(personId)}/access`, HostAccessResponseSchema, { signal });
export type PersonAccessChange = { id: string } & (
  | { kind: "bots"; level: BotAccessLevel; acknowledgeProviderTerms: boolean }
  | { kind: "mcp-servers"; grant: boolean }
);
export function changePersonAccess(request: HostRequest, personId: string, change: PersonAccessChange) {
  const path = `${person(personId)}/access/${change.kind}/${id(change.id)}`;
  const put = change.kind === "bots" ? change.level !== "none" : change.grant;
  if (!put) return hostEmpty(request, path, remove);
  return hostEmpty(request, path, jsonInit("PUT", change.kind === "bots" ? { level: change.level, acknowledgeProviderTerms: change.acknowledgeProviderTerms } : {}));
}
export const getPersonSessions = async (request: HostRequest, personId: string, signal: AbortSignal) =>
  (await hostJson(request, `${person(personId)}/sessions`, HostSessionsResponseSchema, { signal })).sessions;
export const revokePersonSession = (request: HostRequest, personId: string, kind: "browser" | "device", sessionId: string) =>
  hostEmpty(request, `${person(personId)}/sessions/${kind}/${id(sessionId)}`, remove);
export const setSharedProviderQuota = (request: HostRequest, personId: string, provider: ModelGatewayProvider, quota: SharedProviderQuota) =>
  hostEmpty(request, `${person(personId)}/team-providers/${provider}/quota`, jsonInit("PUT", quota));
export const listMemberProviders = async (request: HostRequest, signal: AbortSignal) =>
  (await hostJson(request, "/api/admin/member-providers", HostMemberProvidersSchema, { signal })).providers;
export const changeMemberProvider = (request: HostRequest, provider: ProviderId, allow: boolean, acknowledgeProviderTerms: boolean) =>
  hostEmpty(request, `/api/admin/member-providers/${provider}`, allow ? jsonInit("PUT", { acknowledgeProviderTerms }) : remove);
export const listMcpServers = async (request: HostRequest, signal: AbortSignal) =>
  (await hostJson(request, "/api/mcp-servers", McpServersResponseSchema, { signal })).servers;
const allMembersWebPath = "/api/admin/host/member-web-access";
const memberWebPath = (personId?: string) => personId ? `${person(personId)}/web-access` : allMembersWebPath;
export const getMemberWebAccess = (request: HostRequest, signal: AbortSignal, personId?: string) =>
  hostJson(request, memberWebPath(personId), MemberWebAccessSettingSchema, { signal });
export const setMemberWebAccess = (request: HostRequest, allowed: boolean, personId?: string) =>
  hostEmpty(request, memberWebPath(personId), jsonInit("PUT", { allowed }));
export const getMemberWebVisits = (request: HostRequest, personId: string, signal: AbortSignal) =>
  hostJson(request, `${person(personId)}/web-visits`, MemberWebVisitsSchema, { signal });
export const setPersonRole = (request: HostRequest, personId: string, role: UserRole) => hostEmpty(request, `${person(personId)}/role`, jsonInit("PUT", { role }));
export const revokePerson = (request: HostRequest, personId: string) => hostEmpty(request, `${person(personId)}/revoke`, { method: "POST" });
export const changeOwnerProvider = (request: HostRequest, personId: string, provider: OwnerGatewayProvider, grant?: OwnerProviderGrantBody) =>
  hostEmpty(request, `${person(personId)}/owner-providers/${provider}`, grant ? jsonInit("PUT", grant) : remove);
export const restorePerson = (request: HostRequest, personId: string) => hostEmpty(request, `${person(personId)}/restore`, { method: "POST" });
export const listInvitations = async (request: HostRequest, signal: AbortSignal) =>
  (await hostJson(request, "/api/admin/invitations", HostInvitesResponseSchema, { signal })).invitations;
export const createInvitation = (request: HostRequest, email: string, role: "admin" | "member") =>
  hostJson(request, "/api/admin/invitations", HostInviteCreatedSchema, jsonInit("POST", { email, role }));
export const revokeInvitation = (request: HostRequest, invitationId: string) => hostEmpty(request, `/api/admin/invitations/${id(invitationId)}`, remove);

export async function readConnections(request: HostRequest, signal: AbortSignal) {
  const config = await hostJson(request, "/api/config", ConnectionsConfigSchema, { signal });
  // Without a connector the host does not serve the other routes.
  if (!config.enabled) return { config, connections: [], connectors: [], catalog: [] };
  const [state, catalog] = await Promise.all([
    hostJson(request, "/api/connections", ConnectionsResponseSchema, { signal }),
    // The names come from the connector. Without them the app's short name still works.
    hostJson(request, "/api/connections/catalog", ConnectionCatalogSchema, { signal }).catch(() => ({ apps: [] })),
  ]);
  return { config, ...state, catalog: catalog.apps };
}
export const beginConnect = (request: HostRequest, body: BeginConnectBody) => hostJson(request, "/api/connections/connect", ConnectBeginSchema, jsonInit("POST", body));
export const checkConnect = (request: HostRequest, body: BeginConnectBody) => hostJson(request, "/api/connections/connect/check", ConnectCheckSchema, jsonInit("POST", body));
export const removeConnection = (request: HostRequest, connectionId: string) => hostEmpty(request, `/api/connections/${id(connectionId)}`, remove);
export const listGrants = async (request: HostRequest, botId: string, signal: AbortSignal) =>
  (await hostJson(request, `${bot(botId)}/connection-grants`, BotConnectionGrantsResponseSchema, { signal })).grants;
export const grantAllTools = (request: HostRequest, botId: string, connectionId: string) =>
  hostJson(request, `${bot(botId)}/connection-grants/${id(connectionId)}`, BotConnectionGrantResponseSchema, jsonInit("PUT", { allowAllTools: true, allowedTools: [] }));
export const removeGrant = (request: HostRequest, botId: string, connectionId: string) => hostEmpty(request, `${bot(botId)}/connection-grants/${id(connectionId)}`, remove);

export const readVault = (request: HostRequest, signal: AbortSignal) => hostJson(request, "/api/vault", VaultResponseSchema, { signal, cache: "no-store" });
export const updateVaultKey = (request: HostRequest, keyId: string, body: VaultApiKeyUpdate) =>
  hostEmpty(request, `/api/vault/keys/${id(keyId)}`, { ...jsonInit("PATCH", body), redirect: "error" });
export const deleteVaultKey = (request: HostRequest, keyId: string) => hostEmpty(request, `/api/vault/keys/${id(keyId)}`, remove);
export const deleteWebsiteLogin = (request: HostRequest, botId: string, loginId: string) => hostEmpty(request, `${bot(botId)}/sandbox/website-logins/${id(loginId)}`, remove);

type MemoryInput = { text?: string; inclusion?: BotMemoryInclusion; site?: string | null };
export const listMemories = (request: HostRequest, botId: string, signal: AbortSignal) => hostJson(request, `${bot(botId)}/memories`, BotMemoryListSchema, { signal });
export const createMemory = (request: HostRequest, botId: string, input: MemoryInput & { text: string }) =>
  hostJson(request, `${bot(botId)}/memories`, BotMemoryResponseSchema, jsonInit("POST", input));
export const updateMemory = (request: HostRequest, botId: string, memoryId: string, input: MemoryInput) =>
  hostJson(request, `${bot(botId)}/memories/${id(memoryId)}`, BotMemoryResponseSchema, jsonInit("PATCH", input));
export const deleteMemory = (request: HostRequest, botId: string, memoryId: string) => hostEmpty(request, `${bot(botId)}/memories/${id(memoryId)}`, remove);

export async function readBotSkills(request: HostRequest, botId: string, signal: AbortSignal) {
  const [library, bindings] = await Promise.all([
    hostJson(request, "/api/skills", SkillListSchema, { signal }), hostJson(request, `${bot(botId)}/skills`, BotSkillListSchema, { signal }),
  ]);
  return { skills: library.skills, bindings: bindings.skills };
}
export const setBotSkill = (request: HostRequest, botId: string, skillId: string, body: SetBotSkill) => hostEmpty(request, `${bot(botId)}/skills/${id(skillId)}`, jsonInit("PUT", body));

const personalPath = (provider: ProviderId) => `/api/me/providers/${provider}`;
export const startPersonalProvider = (request: HostRequest, provider: ProviderId) =>
  hostJson(request, `${personalPath(provider)}/login`, PersonalProviderFlowSchema, { method: "POST", cache: "no-store" });
export const pollPersonalProvider = (request: HostRequest, provider: ProviderId, flow: string, signal: AbortSignal) =>
  hostJson(request, `${personalPath(provider)}/login/${flow}`, PersonalProviderFlowSchema, { signal, cache: "no-store" });
export const answerPersonalProvider = (request: HostRequest, provider: ProviderId, flow: string, answer: PersonalProviderAnswer) =>
  hostJson(request, `${personalPath(provider)}/login/${flow}/answer`, PersonalProviderFlowSchema, { ...jsonInit("POST", answer), cache: "no-store" });
export const cancelPersonalProvider = (request: HostRequest, provider: ProviderId, flow: string) =>
  hostEmpty(request, `${personalPath(provider)}/login/${flow}/cancel`, { method: "POST", cache: "no-store" });
export const disconnectPersonalProvider = (request: HostRequest, provider: ProviderId) =>
  hostEmpty(request, `${personalPath(provider)}/disconnect`, { method: "POST", cache: "no-store" });

const gatewayPath = (provider: ProviderId) => `${personalPath(provider)}/gateway`;
const gatewayFlow = (request: HostRequest, path: string, init: RequestInit = {}) =>
  hostJson(request, path, GatewaySignInFlowSchema, { method: "POST", cache: "no-store", ...init });
export const startGatewaySignIn = (request: HostRequest, provider: ProviderId) => gatewayFlow(request, `${gatewayPath(provider)}/login`);
/** A short gateway outage keeps the flow and checks again, as on the web, until the flow expires. */
export async function pollGatewaySignIn(request: HostRequest, provider: ProviderId, flow: GatewaySignInFlow, signal: AbortSignal, now = Date.now) {
  try {
    return await gatewayFlow(request, `${gatewayPath(provider)}/login/${flow.id}/poll`, { signal });
  } catch (error) {
    const retryAfterMs = Math.max(1000, Math.min(flow.pollAfterMs ?? 1000, 5000));
    const unavailable = error instanceof TypeError || (error instanceof HostResponseError && [502, 503, 504].includes(error.status));
    if (unavailable && !signal.aborted && now() + retryAfterMs < flow.expiresAt) return { ...flow, pollAfterMs: retryAfterMs };
    throw error;
  }
}
export const answerGatewaySignIn = (request: HostRequest, provider: ProviderId, flow: GatewaySignInFlow, secret: string) =>
  gatewayFlow(request, `${gatewayPath(provider)}/login/${flow.id}/answer`, jsonInit("POST", sealGatewayAnswer(flow, secret)));
export const cancelGatewaySignIn = (request: HostRequest, provider: ProviderId, flowId: string) =>
  hostEmpty(request, `${gatewayPath(provider)}/login/${flowId}/cancel`, { method: "POST", cache: "no-store" });
export const disconnectGatewaySignIn = (request: HostRequest, provider: ProviderId) =>
  hostEmpty(request, `${gatewayPath(provider)}/disconnect`, { method: "POST", cache: "no-store" });
/** Leave this host as a member or admin: the host revokes every session and device key of the caller. */
export const leaveHost = (request: HostRequest) => hostEmpty(request, "/api/me/leave", { method: "POST" });

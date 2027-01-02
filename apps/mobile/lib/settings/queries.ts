import { isHostManager, type UserRole } from "@ownbot/contracts";
import { queryKeys } from "@ownbot/client-core";
import { useQuery, type QueryKey } from "@tanstack/react-query";
import type { HostRequest } from "../api/host";
import { useSession } from "../session/session";
import { useAuth } from "../session/session-root";
import * as api from "./api";

const settingKey = (...parts: QueryKey) => ["mobile", "settings", ...parts];

/** Settings are read again each time their screen opens and are never saved on the phone. */
function useSetting<Data>(key: QueryKey, read: (request: HostRequest, signal: AbortSignal) => Promise<Data>, poll?: (data: Data | undefined) => number | false, enabled = true) {
  const { request, foreground } = useSession();
  return useQuery({ queryKey: key, enabled: enabled && !!foreground, refetchOnMount: "always", gcTime: 0, retry: false,
    queryFn: ({ signal }) => read(request, signal), refetchInterval: poll ? (query) => poll(query.state.data as Data | undefined) : false });
}

export function useRole(): UserRole | undefined {
  const { state } = useAuth();
  return state.status === "signed-in" ? state.me.user.role : undefined;
}
export const useHostManager = () => isHostManager(useRole());

const SIGN_IN_POLL_MS = 2_000;
export const useWorkspaceProviders = (enabled = true) => {
  const { state } = useAuth();
  const userId = state.status === "signed-in" ? state.me.user.id : undefined;
  return useSetting(settingKey("workspace-providers", userId), api.listWorkspaceProviders, undefined, enabled);
};
export const useProviderSettings = () => useSetting(settingKey("providers"), api.listProviderSettings, (data) =>
  data?.providers.some(({ status, installTask }) => status === "connecting" || (installTask && !installTask.failed)) ? SIGN_IN_POLL_MS : false);
export const useMemberWebAccess = (personId?: string) => useSetting(settingKey("member-web-access", personId),
  (request, signal) => api.getMemberWebAccess(request, signal, personId));
export const usePeople = () => useSetting(settingKey("people"), api.listPeople);
export const usePersonAccess = (personId: string) => useSetting(settingKey("person-access", personId), (request, signal) => api.getPersonAccess(request, personId, signal));
export const usePersonSessions = (personId: string) => useSetting(settingKey("person-sessions", personId), (request, signal) => api.getPersonSessions(request, personId, signal));
export const useSignInActivity = () => useSetting(settingKey("sign-in-activity"), api.listSignInActivity);
export const useMemberProviders = (enabled: boolean) => useSetting(settingKey("member-providers"), api.listMemberProviders, undefined, enabled);
export const useMcpServers = () => useSetting(settingKey("mcp-servers"), api.listMcpServers);
export const useInvitations = () => useSetting(queryKeys.hostInvitations, api.listInvitations);
export const useConnections = () => useSetting(settingKey("connections"), api.readConnections);
export const useGrants = (botId: string) => useSetting(settingKey("grants", botId), (request, signal) => api.listGrants(request, botId, signal));
export const useVault = () => useSetting(settingKey("vault"), api.readVault);
export const useMemories = (botId: string) => useSetting(settingKey("memories", botId), (request, signal) => api.listMemories(request, botId, signal));
export const useBotSkills = (botId: string) => useSetting(settingKey("skills", botId), (request, signal) => api.readBotSkills(request, botId, signal));

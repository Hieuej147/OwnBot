import { useIsMutating, useMutation, useQuery, useQueryClient } from "@tanstack/react-query";
import type { ProviderCommand, ProviderId, ProviderNativeToolMode } from "@ownbot/contracts";
import { useMe } from "../auth/queries";
import { ApiError } from "../../api/client";
import { listWorkspaceProviders, listProviderModels, listProviderSettings, updateProviderNativeTools, updateProviderPreference, updateProviderSetting } from "../../api/providers";

const providerQuery = ["provider-settings"];
const commandKey = ["provider-command"];
const modelsQuery = (id: ProviderId | null) => [...providerQuery, id, "models"];

export function useWorkspaceProviders(enabled: boolean) {
  const userId = useMe().data?.id;
  return useQuery({ queryKey: ["workspace-providers", userId], queryFn: ({ signal }) => listWorkspaceProviders(signal), enabled: enabled && Boolean(userId) });
}

export function useProviderModels(id: ProviderId | null, personal = false) {
  const userId = useMe().data?.id;
  return useQuery({
    queryKey: personal ? ["workspace-providers", userId, id, "models"] : modelsQuery(id),
    queryFn: ({ signal }) => listProviderModels(id!, signal, personal),
    enabled: id !== null && (!personal || !!userId),
    staleTime: personal ? 0 : 60_000,
    ...(personal ? { gcTime: 0 } : {}),
    retry: false,
  });
}

export function isProviderSettingsForbidden(error: unknown) {
  return error instanceof ApiError && error.status === 403;
}

export function useProviderSettings(enabled = true, poll = false) {
  const applying = useIsMutating({ mutationKey: commandKey }) > 0;
  return useQuery({
    queryKey: providerQuery,
    queryFn: ({ signal }) => listProviderSettings(signal),
    enabled,
    retry: (failureCount, error) => failureCount < 1 && !isProviderSettingsForbidden(error),
    refetchInterval: (query) => {
      if (!poll || isProviderSettingsForbidden(query.state.error)) return false;
      const providers = query.state.data?.providers;
      if (applying || providers?.some(({ status, update, installTask }) =>
        status === "connecting" || update?.checking || (installTask && !installTask.failed))) return 1000;
      if (query.state.data?.checkForCliUpdates) return 60_000;
      return providers?.some(({ version }) => version !== null) ? 60_000 : false;
    },
  });
}

export function useProviderCommand(id: ProviderId) {
  const queryClient = useQueryClient();
  return useMutation({
    mutationKey: commandKey,
    mutationFn: (command: ProviderCommand) => updateProviderSetting(id, command),
    gcTime: 0,
    onSuccess: async (updated, command) => {
      if (command.action === "refresh_models") {
        await queryClient.invalidateQueries({ queryKey: modelsQuery(id) });
        return;
      }
      await queryClient.cancelQueries({ queryKey: providerQuery, exact: true });
      queryClient.setQueryData<Awaited<ReturnType<typeof listProviderSettings>>>(providerQuery, (previous) => previous && {
        ...previous,
        providers: previous.providers.map((entry) => entry.id === updated.id ? updated : entry),
      });
      void queryClient.invalidateQueries({ queryKey: modelsQuery(id) });
    },
  });
}

export function useProviderUpdatePreference() {
  const client = useQueryClient();
  return useMutation({
    mutationFn: updateProviderPreference,
    onSuccess: () => client.invalidateQueries({ queryKey: providerQuery, exact: true }),
  });
}

export function useProviderNativeTools(id: ProviderId) {
  const client = useQueryClient();
  return useMutation({
    mutationFn: (mode: ProviderNativeToolMode) => updateProviderNativeTools(id, mode),
    onSuccess: () => client.invalidateQueries({ queryKey: providerQuery, exact: true }),
  });
}

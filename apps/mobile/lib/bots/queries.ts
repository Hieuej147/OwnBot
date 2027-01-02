import { resolveAvatar, workspaceOwnerModel, type BotRecord, type ProviderId } from "@ownbot/contracts";
import { useMutation, useQuery, useQueryClient } from "@tanstack/react-query";
import { useCallback } from "react";
import { mobileBotsKey } from "../inbox/inbox";
import { useSession } from "../session/session";
import { useAuth } from "../session/session-root";
import { useWorkspaceProviders } from "../settings/queries";
import { commandProvider } from "../settings/api";
import { listBotProviders, listBotRecords, listModels } from "./api";

/** Under the chat list's bots, so a change signal marks both as old. */
const recordsKey = [...mobileBotsKey, "records"] as const;
const modelsKey = (provider: ProviderId | null) => ["mobile", "models", provider] as const;

export function useMember() {
  const { state } = useAuth();
  return state.status === "signed-in" && state.me.user.role === "member";
}

export function useBotRecords() {
  const { request, foreground } = useSession();
  return useQuery({ queryKey: recordsKey, enabled: !!foreground, staleTime: Infinity, queryFn: ({ signal }) => listBotRecords(request, signal) });
}

export function useBotRecord(id: string) {
  const query = useBotRecords();
  return { ...query, bot: query.data?.find((bot) => bot.id === id) };
}

export function useBotsChanged() {
  const client = useQueryClient();
  return useCallback(() => client.invalidateQueries({ queryKey: mobileBotsKey }), [client]);
}

export function useBotProviders(enabled: boolean) {
  const { state } = useAuth();
  const user = state.status === "signed-in" ? state.me.user : undefined;
  const { request, foreground } = useSession();
  return useQuery({ queryKey: ["mobile", "bot-providers", user?.id, user?.role], enabled: enabled && !!foreground && !!user,
    queryFn: ({ signal }) => listBotProviders(request, user?.role !== "owner", signal) });
}

export function useModels(provider: ProviderId | null) {
  const { state } = useAuth();
  const user = state.status === "signed-in" ? state.me.user : undefined;
  const personal = user?.role !== "owner";
  const { request, foreground } = useSession();
  return useQuery({
    queryKey: personal ? [...modelsKey(provider), user?.id, "personal"] : modelsKey(provider),
    enabled: !!provider && !!user && !!foreground,
    staleTime: personal ? 0 : 60_000, ...(personal ? { gcTime: 0, retry: false } : {}),
    queryFn: ({ signal }) => listModels(request, provider!, signal, personal),
  });
}

export function useOwnerModel(provider: ProviderId | null, privateBot: boolean) {
  const member = useMember();
  const workspace = useWorkspaceProviders(member && provider !== null);
  return {
    model: workspaceOwnerModel(member ? workspace.data?.providers.find(({ id }) => id === provider) : undefined, privateBot),
    loading: member && provider !== null && workspace.data === undefined,
  };
}

export function useRefreshModels() {
  const { request } = useSession();
  const client = useQueryClient();
  return useMutation({
    mutationFn: (provider: ProviderId) => commandProvider(request, provider, { action: "refresh_models" }),
    onSuccess: (_setting, provider) => client.invalidateQueries({ queryKey: modelsKey(provider) }),
  });
}

export function lookOf(bot: BotRecord) {
  return { color: bot.color, avatar: resolveAvatar(bot) };
}

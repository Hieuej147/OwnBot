import { resolveAvatar, type BotRecord, type ProviderId } from "@ownbot/contracts";
import { useQuery, useQueryClient } from "@tanstack/react-query";
import { useCallback } from "react";
import { mobileBotsKey } from "../inbox/inbox";
import { useSession } from "../session/session";
import { useAuth } from "../session/session-root";
import { listBotProviders, listBotRecords, listModels } from "./api";

/** Under the chat list's bots, so a change signal marks both as old. */
const recordsKey = [...mobileBotsKey, "records"] as const;

export function useMember() {
  const { state } = useAuth();
  return state.status === "signed-in" && state.me.user.role === "member";
}

export function useBotRecords() {
  const { request, foreground } = useSession();
  return useQuery({ queryKey: recordsKey, enabled: !!foreground, queryFn: ({ signal }) => listBotRecords(request, signal) });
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
  const member = useMember();
  const { request, foreground } = useSession();
  return useQuery({ queryKey: ["mobile", "bot-providers", member], enabled: enabled && !!foreground,
    queryFn: ({ signal }) => listBotProviders(request, member, signal) });
}

/** Members cannot read a provider's model list. They type a model ID or keep the default. */
export function useModels(provider: ProviderId | null) {
  const member = useMember();
  const { request, foreground } = useSession();
  return useQuery({ queryKey: ["mobile", "models", provider], enabled: !!provider && !member && !!foreground, staleTime: 60_000,
    queryFn: ({ signal }) => listModels(request, provider!, signal) });
}

export function lookOf(bot: BotRecord) {
  return { color: bot.color, avatar: resolveAvatar(bot) };
}

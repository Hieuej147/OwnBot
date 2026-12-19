import { useQuery } from "@tanstack/react-query";
import { getComputerScreenStatus, getComputerStatus, getPendingTakeovers } from "../../api/sandbox-screen";

export const pendingTakeoversKey = ["sandbox", "takeovers"] as const;
export const computerStatusKey = (botId: string) => ["sandbox", "screen", botId] as const;
export const computerScreenStatusKey = (botId: string) => [...computerStatusKey(botId), "desktop"] as const;

export function usePendingTakeovers(enabled = true) {
  return useQuery({
    queryKey: pendingTakeoversKey, queryFn: ({ signal }) => getPendingTakeovers(signal),
    enabled, refetchInterval: enabled ? 4_000 : false, retry: false,
  });
}

export function useComputerStatus(botId: string) {
  return useQuery({
    queryKey: computerStatusKey(botId), queryFn: ({ signal }) => getComputerStatus(botId, signal),
    refetchInterval: 4_000, retry: false,
  });
}

export function useComputerScreenStatus(botId: string) {
  return useQuery({
    queryKey: computerScreenStatusKey(botId), queryFn: ({ signal }) => getComputerScreenStatus(botId, signal),
    refetchInterval: 4_000, retry: false,
  });
}

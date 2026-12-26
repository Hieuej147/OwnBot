import { useQuery } from "@tanstack/react-query";
import type { BotConnectionApp } from "@ownbot/contracts";
import { createContext } from "react";
import { botConnectionCatalog, connectionsConfig } from "../../api/connections";

const empty: readonly BotConnectionApp[] = [];
export const ToolAppCatalog = createContext(empty);

export function useToolAppCatalog(botId: string): readonly BotConnectionApp[] {
  const config = useQuery({ queryKey: ["connections-config"], queryFn: connectionsConfig, retry: false });
  const { data, isError } = useQuery({
    queryKey: ["connections", "tool-app-catalog", botId],
    queryFn: ({ signal }) => botConnectionCatalog(botId, signal),
    enabled: config.data?.enabled === true,
    refetchOnWindowFocus: true,
    retry: false,
  });
  return config.data?.enabled && !isError && data ? data : empty;
}

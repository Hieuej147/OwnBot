import { BotConnectionCatalogSchema, ConnectionsConfigSchema, type BotConnectionApp } from "@ownbot/contracts";
import { useQuery } from "@tanstack/react-query";
import { createContext } from "react";
import { hostJson } from "../api/json";
import { useSession } from "../session/session";

const empty: readonly BotConnectionApp[] = [];
export const ToolAppCatalog = createContext(empty);

export function useToolAppCatalog(botId: string, focused: boolean): readonly BotConnectionApp[] {
  const { foreground, origin, request, userId } = useSession();
  const { data, isError } = useQuery({
    queryKey: ["mobile", "tool-app-catalog", origin, userId, botId],
    enabled: focused && !!foreground,
    retry: false,
    queryFn: async ({ signal }) => {
      const config = await hostJson(request, "/api/config", ConnectionsConfigSchema, { signal });
      if (!config.enabled) return empty;
      const { apps } = await hostJson(request, `/api/connections/catalog?botId=${encodeURIComponent(botId)}`, BotConnectionCatalogSchema, { signal });
      return apps.map((app) => ({ ...app, logo: app.logo ? new URL(app.logo, origin).href : null }));
    },
  });
  return !isError && data ? data : empty;
}

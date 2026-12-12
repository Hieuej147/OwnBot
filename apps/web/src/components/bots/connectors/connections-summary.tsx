import { useQuery } from "@tanstack/react-query";
import type { BotRecord } from "../../../api/bots";
import { listBotMcpGrants, listMcpServers } from "../../../api/mcp-servers";
import { connectionGrants, connectionsConfig, listConnections } from "../../../api/connections";
import { CONNECTION_GRANTS_KEY, CONNECTIONS_KEY } from "./apps-section";
import { queryKeys } from "@ownbot/client-core";
import { Button } from "../../ui/button";

export default function ConnectionsSummary({ bot, onManage }: { bot: BotRecord; onManage: () => void }) {
  return <section aria-label="Connections" className="grid gap-2 border-t border-border pt-4">
    <h3 className="text-xs font-semibold tracking-wide text-muted-foreground uppercase">Connections</h3>
    {bot.runtime.kind === "cli" ? <LocalSummary botId={bot.id} onManage={onManage} /> : <p className="text-sm text-muted-foreground">The external agent manages its own tools and connections.</p>}
  </section>;
}

function LocalSummary({ botId, onManage }: { botId: string; onManage: () => void }) {
  const servers = useQuery({ queryKey: queryKeys.mcpServers, queryFn: listMcpServers });
  const grants = useQuery({ queryKey: queryKeys.botMcpGrants(botId), queryFn: () => listBotMcpGrants(botId) });
  const config = useQuery({ queryKey: ["connections-config"], queryFn: connectionsConfig });
  const connections = useQuery({ queryKey: CONNECTIONS_KEY, queryFn: listConnections, enabled: config.data?.enabled === true });
  const accountGrants = useQuery({ queryKey: [...CONNECTION_GRANTS_KEY, botId], queryFn: () => connectionGrants(botId), enabled: config.data?.enabled === true });
  if (servers.isError || grants.isError || config.isError || (config.data?.enabled && (connections.isError || accountGrants.isError))) return <p role="alert" className="text-sm">Could not load connections.</p>;
  if (!servers.data || !grants.data || !config.data || (config.data.enabled && (!connections.data || !accountGrants.data))) return <p role="status" className="text-sm text-muted-foreground">Loading connections…</p>;
  const mcp = servers.data.filter((server) => grants.data.some((grant) => grant.serverId === server.id));
  const accounts = connections.data?.connections.filter((connection) => connection.status === "active" && accountGrants.data?.some((grant) => grant.connectionId === connection.id)) ?? [];
  return <><p className="text-sm text-muted-foreground">{[...accounts.map((connection) => connection.app), ...mcp.map((server) => `${server.name}${server.enabled ? "" : " (disabled)"}`)].join(" · ") || "No connections assigned."}</p><Button size="sm" variant="outline" onClick={onManage}>Manage connections</Button></>;
}

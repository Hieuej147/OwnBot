import { useState } from "react";
import { BotAccessLevelSchema, CLI_SHARING_TERMS, SHARED_PROVIDER_ACCESS } from "@ownbot/contracts";
import type { usePersonAccess } from "../../lib/people/queries";
import { Switch } from "../ui/switch";
import { Select } from "../ui/select";

export function PersonGrants({ owner, member, data }: { owner: boolean; member: boolean; data: ReturnType<typeof usePersonAccess> }) {
  const { bots, servers, access, change } = data;
  const [acknowledge, setAcknowledge] = useState(false);
  return (
    <>
      {owner && member && <label className="flex items-start gap-2">
        <Switch label="Acknowledge provider terms" checked={acknowledge} onChange={setAcknowledge} />
        <span>{CLI_SHARING_TERMS}</span>
      </label>}
      {member && access.data && bots.data?.filter((bot) => !bot.memberPrivate).map((bot) => {
        const provider = bot.runtime.kind === "cli" ? bot.runtime.provider : null;
        const shared = provider && SHARED_PROVIDER_ACCESS[provider];
        const level = access.data.botLevels.find(({ botId }) => botId === bot.id)?.level ?? (access.data.bots.includes(bot.id) ? "chat" : "none");
        const unavailable = !!provider && (!owner || !acknowledge || !shared);
        return <label key={bot.id} className="flex items-center justify-between gap-2">
          <span>
            {bot.name}{provider && !shared ? " (sharing unavailable)" : ""}
            {shared && owner && <span className="block text-muted-foreground">{shared.terms}</span>}
          </span>
          <Select aria-label={`${bot.name} access`} value={level} disabled={change.isPending} onChange={(event) => change.mutate({
            kind: "bots", id: bot.id, level: BotAccessLevelSchema.parse(event.target.value), acknowledgeProviderTerms: acknowledge,
          })}>
            <option value="none">None</option>
            <option value="chat" disabled={unavailable && level !== "chat"}>Chat</option>
            <option value="manage" disabled={unavailable && level !== "manage"}>Manage</option>
          </Select>
        </label>;
      })}
      {access.data && servers.data?.map((server) => {
        const grant = !access.data.mcpServers.includes(server.id);
        return <label key={server.id} className="flex items-center gap-2">
          <Switch label={server.name} checked={!grant} disabled={change.isPending}
            onChange={() => change.mutate({ kind: "mcp-servers", id: server.id, grant })} />
          {server.name}
        </label>;
      })}
    </>
  );
}

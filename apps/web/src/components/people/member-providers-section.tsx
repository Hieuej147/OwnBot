import { useState } from "react";
import { useMutation, useQuery, useQueryClient } from "@tanstack/react-query";
import { CLI_SHARING_TERMS, PROVIDER_NAMES, SHARED_CLI_PROVIDERS, SHARED_PROVIDER_ACCESS, type ProviderId } from "@ownbot/contracts";
import { changeHostMemberProvider, listHostMemberProviders } from "../../lib/people/management";
import { SettingsGroup } from "../ui/settings-rows";
import { Switch } from "../ui/switch";

const providersKey = ["admin", "member-providers"];

export function MemberProvidersSection() {
  const [acknowledge, setAcknowledge] = useState(false);
  const queries = useQueryClient();
  const providers = useQuery({ queryKey: providersKey, queryFn: listHostMemberProviders });
  const change = useMutation({
    mutationFn: ({ provider, allow }: { provider: ProviderId; allow: boolean }) => changeHostMemberProvider(provider, allow, acknowledge),
    onSuccess: () => queries.invalidateQueries({ queryKey: providersKey }),
  });

  return <SettingsGroup title="Providers for members’ private bots" label="Providers for members’ private bots">
    <div className="space-y-3 px-4 py-3 text-sm">
      <p className="text-muted-foreground">Approved providers show as pending in private workspaces.</p>
      <label className="flex items-start gap-2">
        <Switch label="Acknowledge provider terms" checked={acknowledge} onChange={setAcknowledge} />
        <span>{CLI_SHARING_TERMS}</span>
      </label>
      {providers.data && SHARED_CLI_PROVIDERS.map((provider) => {
        const allowed = providers.data.includes(provider);
        const access = SHARED_PROVIDER_ACCESS[provider]!;
        return <label className="flex items-start gap-2" key={provider}>
          <Switch label={PROVIDER_NAMES[provider]} checked={allowed} disabled={change.isPending || (!allowed && !acknowledge)}
            onChange={(allow) => change.mutate({ provider, allow })} />
          <span>
            <span className="block">{PROVIDER_NAMES[provider]}</span>
            <span className="block text-muted-foreground">{access.terms} Save the {access.key} in Settings, Providers, {PROVIDER_NAMES[provider]}.</span>
          </span>
        </label>;
      })}
      {(providers.isError || change.isError) && <p role="alert">Could not manage member providers.</p>}
    </div>
  </SettingsGroup>;
}

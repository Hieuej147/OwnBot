import { useState } from "react";
import { IconChevronRight } from "@tabler/icons-react";
import { PROVIDER_NAMES, type ProviderSetting } from "@ownbot/contracts";
import { Link } from "react-router-dom";
import { providerSettingsPath } from "../../app/routes";
import { providerStatus } from "@ownbot/client-core";
import { Input } from "../ui/input";
import { Badge, SettingsGroup } from "../ui/settings-rows";
import { ProviderMark } from "./provider-mark";

function ProviderRow({ setting }: { setting: ProviderSetting }) {
  return (
    <Link to={providerSettingsPath(setting.id)}
      className="flex min-h-14 items-center gap-3 rounded-lg px-4 py-2 hover:bg-muted/50 focus-visible:outline-2 focus-visible:-outline-offset-2 focus-visible:outline-ring">
      <span className="grid size-8 shrink-0 place-items-center rounded-lg bg-muted"><ProviderMark id={setting.id} /></span>
      <span className="grid min-w-0 flex-1 gap-0.5">
        <span className="text-sm font-medium">{PROVIDER_NAMES[setting.id]}</span>
        <span className="text-xs text-muted-foreground">{providerStatus(setting)}{setting.version && ` · v${setting.version}`}</span>
      </span>
      {setting.updateVersion && <Badge>Update available</Badge>}
      <IconChevronRight aria-hidden="true" className="size-4 shrink-0 text-muted-foreground" />
    </Link>
  );
}

export function ProviderList({ providers }: { providers: readonly ProviderSetting[] }) {
  const [search, setSearch] = useState("");
  const term = search.trim().toLowerCase();
  const matches = providers.filter((setting) => [PROVIDER_NAMES[setting.id], providerStatus(setting)]
    .some((text) => text.toLowerCase().includes(term)));
  const isInUse = ({ status, gatewaySignIn }: ProviderSetting) => status === "ready" || status === "rate_limited" || status === "connecting" ||
    gatewaySignIn?.state === "ready" || gatewaySignIn?.state === "connecting";
  const connected = matches.filter(isInUse);
  const other = matches.filter((setting) => !isInUse(setting));

  return (
    <div className="grid gap-5">
      <section aria-labelledby="connected-providers">
        <div className="mb-2 flex flex-wrap items-center justify-between gap-2 px-1">
          <h2 id="connected-providers" className="text-sm font-medium">Connected providers</h2>
          <Input type="search" aria-label="Search providers" placeholder="Search providers" value={search}
            onChange={(event) => setSearch(event.target.value)} className="h-8 w-44" />
        </div>
        <SettingsGroup>
          {connected.length > 0 ? connected.map((setting) => <ProviderRow key={setting.id} setting={setting} />) : (
            <p className="px-4 py-3 text-sm text-muted-foreground">
              {term ? other.length ? "No connected providers match your search." : "No providers match your search." : "No providers connected."}
            </p>
          )}
        </SettingsGroup>
      </section>
      {other.length > 0 && (
        <section aria-labelledby="other-providers">
          <h2 id="other-providers" className="mb-2 px-1 text-sm font-medium">Other providers</h2>
          <SettingsGroup>{other.map((setting) => <ProviderRow key={setting.id} setting={setting} />)}</SettingsGroup>
        </section>
      )}
    </div>
  );
}

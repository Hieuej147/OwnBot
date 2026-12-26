import { useLayoutEffect, useRef } from "react";
import { useLocation } from "react-router-dom";
import { providerAnchor, providerUsageAnchor, readProviderAnchor } from "../../app/routes";
import { usePageSidebar } from "../../app/use-page-sidebar";
import PageShell from "../../components/layout/page-shell";
import { UsageSection } from "../../components/providers/usage-section";
import { ProviderDetails } from "../../components/providers/provider-details";
import { ProviderList } from "../../components/providers/provider-list";
import { Button } from "../../components/ui/button";
import { SettingsGroup, SettingsRow } from "../../components/ui/settings-rows";
import { Switch } from "../../components/ui/switch";
import { useMe } from "../../lib/auth/queries";
import { managedProviders } from "@ownbot/client-core";
import { isProviderSettingsForbidden, useProviderSettings, useProviderUpdatePreference } from "../../lib/providers/queries";

function ProviderUpdatePreference({ enabled }: { enabled: boolean }) {
  const preference = useProviderUpdatePreference();
  return (
    <SettingsGroup label="Host provider settings">
      <SettingsRow label="Check for CLI updates" control={
        <Switch label="Check for CLI updates" checked={enabled} disabled={preference.isPending}
          onChange={(checked) => preference.mutate(checked)} />
      }>
        {preference.isError && <p role="alert" className="text-sm text-destructive">Could not save the update preference.</p>}
      </SettingsRow>
    </SettingsGroup>
  );
}

export default function ProvidersPage() {
  const { openSidebar } = usePageSidebar();
  const { hash } = useLocation();
  const catalog = useProviderSettings(true, true);
  const owner = useMe().data?.role === "owner";
  const forbidden = isProviderSettingsForbidden(catalog.error);
  const providers = managedProviders(forbidden ? [] : catalog.data?.providers ?? []);
  const providerId = readProviderAnchor(hash);
  const active = providers.find(({ id }) => id === providerId);
  const checksEnabled = catalog.data?.checkForCliUpdates;
  const target = hash === `#${providerUsageAnchor}` ? providerUsageAnchor : active && providerAnchor(active.id);
  const loadingProviders = catalog.isPending;
  const lastTarget = useRef<string | undefined>(undefined);

  useLayoutEffect(() => {
    const changed = target !== lastTarget.current;
    lastTarget.current = target;
    const section = target ? document.getElementById(target) : null;
    if (!section) return;
    if (changed) section.focus({ preventScroll: true });
    if (changed || document.activeElement === section) section.scrollIntoView?.({ block: "start" });
  }, [target, loadingProviders]);

  return (
    <PageShell title="Providers" onOpenSidebar={openSidebar} action={!forbidden && (
      <Button size="sm" variant="outline" disabled={catalog.isFetching} onClick={() => void catalog.refetch()}>Refresh providers</Button>
    )}>
      {loadingProviders && <p role="status" className="text-sm text-muted-foreground">Loading providers…</p>}
      {catalog.isError && <p role="alert" className="text-sm text-muted-foreground">
        {forbidden ? "Only the host owner and administrators can manage provider accounts." : "Could not load provider settings."}
      </p>}
      {!forbidden && catalog.data && (active ? <ProviderDetails key={active.id} setting={active} owner={owner} checksEnabled={checksEnabled} nativeTools={catalog.data.nativeTools?.[active.id]} /> : <>
        {owner && checksEnabled !== undefined && <ProviderUpdatePreference enabled={checksEnabled} />}
        {providers.length ? <ProviderList providers={providers} /> : <p className="text-sm text-muted-foreground">This host has no managed providers.</p>}
      </>)}
      <UsageSection provider={providerId} />
    </PageShell>
  );
}
